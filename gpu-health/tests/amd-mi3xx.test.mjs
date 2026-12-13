// AMD Instinct MI300X and MI355X through device-metrics-exporter: thermal violation residency as the throttle share,
// socket power, and compute partitions (SPX, DPX, CPX), on fixtures in the exporter's documented shape
// (tests/fixtures/amd/README.md). A secondary partition's placeholder 0 W must never read as a measurement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { samplesFromExporter, detectVendor } from '../src/ingest.mjs';
import { loadConfig } from '../src/config.mjs';
import { assessHealth } from '../src/health.mjs';
import { coverage } from '../src/vendors.mjs';

const cfg = loadConfig();
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'amd');
const read = f => fs.readFileSync(path.join(FIX, f), 'utf8');
const by = (s, gpu) => s.find(x => x.gpu === gpu);

test('MI300X SPX: eight GPUs, socket power, and the largest thermal violation as the throttle share', () => {
  const text = read('mi300x-spx.prom');
  assert.equal(detectVendor(text), 'amd');
  const s = samplesFromExporter(text, { t: 1000 });
  assert.equal(s.length, 8);
  const g5 = by(s, '5'), g2 = by(s, '2'), g7 = by(s, '7');
  assert.deepEqual([g5.node, g5.vendor, g5.sku, g5.partition, g5.partitionMode], ['mi300x-01', 'amd', 'AMD Instinct MI300X OAM', '0', 'SPX'], 'the mode is upper-cased');
  assert.equal(g5.powerW, 640);
  assert.equal(g5.throttle, 0.37, 'socket thermal 37% beats HBM thermal 12%');
  assert.equal(g2.throttle, 0, 'a package power limit (PPT) is not a thermal limit');
  assert.equal(g7.powerW, 140); assert.equal(g7.sm, 0.03);
  assert.equal(by(s, '0').job, 'llama-70b-0'); assert.equal(g7.job, undefined);
  assert.equal(g5.memTotalGB, 192); assert.equal(g5.tempC, 98); assert.equal(g5.memTempC, 104);
});

test('MI300X CPX: eight logical GPUs; only partition 0 carries power and violations, the rest are absent, not 0 W', () => {
  const s = samplesFromExporter(read('mi300x-cpx.prom'), { t: 1000 });
  assert.deepEqual(s.map(x => x.gpu), ['8', '9', '10', '11', '12', '13', '14', '15'], 'gpu_id stays the device id when it is unique');
  const p0 = by(s, '8');
  assert.deepEqual([p0.partition, p0.partitionMode, p0.powerW, p0.throttle], ['0', 'CPX', 610, 0]);
  for (const x of s.slice(1)) {
    assert.equal(x.powerW, undefined, `partition ${x.partition}: its 0 W is a placeholder, not a reading`);
    assert.equal(x.throttle, undefined, `partition ${x.partition}: violations are the GPU's, reported on partition 0`);
    assert.equal(x.partitionMode, undefined, '"NA" is not a mode');
    assert.equal(x.memTotalGB, 24, 'each CPX partition sees its share of HBM');
    assert.ok(Math.abs(x.sm - 0.7) < 1e-9, 'activity is per partition');
  }
});

test('one physical gpu_id with numbered partitions: each partition is its own device, "gpu.partition"', () => {
  const s = samplesFromExporter(read('mi300x-dpx-shared-id.prom'), { t: 1000 });
  assert.deepEqual(s.map(x => x.gpu).sort(), ['3.0', '3.1'], 'never merged into one device');
  assert.equal(by(s, '3.0').powerW, 520); assert.equal(by(s, '3.1').powerW, undefined);
  assert.equal(by(s, '3.0').partitionMode, 'DPX');
});

test('MI355X: 288 GB HBM, and an uncorrectable ECC count quarantines that GPU and no other', () => {
  const now = 100000, samples = [];
  const clean = samplesFromExporter(read('mi355x-spx.prom').replace(/gpu_ecc_(un)?correct_total\{([^}]*)\} \d+/g, 'gpu_ecc_$1correct_total{$2} 0'), { t: 0 });
  const faulty = samplesFromExporter(read('mi355x-spx.prom'), { t: 0 });
  assert.equal(faulty.length, 8); assert.equal(by(faulty, '1').memTotalGB, 288); assert.equal(by(faulty, '1').sku, 'AMD Instinct MI355X OAM');
  assert.deepEqual([by(faulty, '1').eccSbeTotal, by(faulty, '1').eccDbeTotal], [4, 1]);
  for (let i = 0; i < 24; i++) for (const smp of i < 20 ? clean : faulty) samples.push(Object.assign({}, smp, { t: now - (23 - i) * 600 }));
  const h = assessHealth({ samples, cfg, now });
  assert.equal(h.gpus['mi355x-01/1'].state, 'quarantined');
  for (const g of ['0', '2', '3', '4', '5', '6', '7']) assert.equal(h.gpus[`mi355x-01/${g}`].state, 'serving', g);
});

test('a thermally limited MI300X raises the throttle signal; the power-capped one does not', () => {
  const now = 100000, samples = [];
  const base = samplesFromExporter(read('mi300x-spx.prom'), { t: 0 });
  for (let i = 0; i < 24; i++) for (const smp of base) samples.push(Object.assign({}, smp, { t: now - (23 - i) * 600 }));
  const h = assessHealth({ samples, cfg, now });
  const sig = k => (h.gpus[k].signals || []).map(x => x.key);
  assert.ok(sig('mi300x-01/5').includes('throttle'), `GPU 5: ${JSON.stringify(h.gpus['mi300x-01/5'].signals)}`);
  assert.ok(!sig('mi300x-01/2').includes('throttle'), 'PPT residency alone is not a thermal problem');
});

test('coverage: AMD MI3xx now covers throttle; on a CPX node power is the GPU\'s, seen on one partition in eight', () => {
  const spx = coverage(samplesFromExporter(read('mi300x-spx.prom'), { t: 1 }), cfg)[0];
  assert.equal(spx.vendor, 'amd');
  assert.ok(spx.checks.includes('throttle'), `checks: ${spx.checks}`);
  assert.ok(spx.blind.includes('rowRemap'), 'row-remap counters are still not exported');
  const cpx = coverage(samplesFromExporter(read('mi300x-cpx.prom'), { t: 1 }), cfg)[0];
  assert.equal(cpx.devices, 8);
  // one partition in eight reports power: the check is blind for the partitions, which is what they are
  assert.ok(cpx.blind.includes('power'));
});

test('older exporters and other vendors are unchanged: no partition labels, no partition fields', () => {
  const s = samplesFromExporter('gpu_gfx_activity{gpu_id="0",hostname="a1"} 50\ngpu_power_usage{gpu_id="0",hostname="a1"} 300\n', { t: 1 });
  assert.deepEqual([s[0].gpu, s[0].powerW, s[0].partition, s[0].partitionMode], ['0', 300, undefined, undefined]);
  const nv = samplesFromExporter('DCGM_FI_DEV_POWER_USAGE{gpu="0",Hostname="n1"} 400\n', { t: 1 });
  assert.deepEqual([nv[0].powerW, nv[0].partition], [400, undefined]);
  // a partition id that is not a number is not a partition
  const odd = samplesFromExporter('gpu_gfx_activity{gpu_id="0",gpu_partition_id="NA",hostname="a1"} 50\n', { t: 1, vendor: 'amd' });
  assert.equal(odd[0].partition, undefined);
});
