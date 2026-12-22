// import focus: GPU usage records from any provider's FOCUS cost-and-usage export. The examples are illustrative files
// written from the FOCUS column definitions (not real bills): an Azure-style export (x_SkuDetails carrying the VM size,
// SkuPriceDetails.InstanceType, a reservation, a Purchase, a Tax and a Storage row, a non-GPU VM) and a neocloud's
// FOCUS 1.5 export (Bare Metal GPU servers named the provider's own way with GpuCount, GPU-Hours, Dynamic pricing, a
// CPU bare-metal server, a Credit).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as F from '../src/focus-import.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), EX = path.join(here, '..', 'examples', 'focus'), CLI = path.join(here, '..', 'tools', 'ledger.mjs');
const AZ = path.join(EX, 'gpu-compute-azure.csv'), NEO = path.join(EX, 'gpu-compute-neocloud.csv');
const file = f => ({ name: path.basename(f), text: fs.readFileSync(f, 'utf8') });
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'focus-import-')), 'usage.jsonl');
const row = (o = {}) => Object.assign({ ChargeCategory: 'Usage', ServiceCategory: 'Compute', ServiceSubcategory: 'Virtual Machines', ServiceProviderName: 'Microsoft',
  ChargePeriodStart: '2026-12-01T00:00:00Z', ChargePeriodEnd: '2026-12-01T01:00:00Z', ResourceId: 'vm-1', SkuPriceDetails: { InstanceType: 'Standard_ND96isr_H100_v5' },
  ConsumedQuantity: 1, ConsumedUnit: 'Hours', BilledCost: 98, EffectiveCost: 60, BillingCurrency: 'USD' }, o);
const one = (o, opt) => F.focusUsage([row(o)], opt);
const gpuH = r => r.gpus * (r.end - r.start) / 3600;

test('the Azure example: GPU VMs from SkuPriceDetails.InstanceType and from x_SkuDetails; everything else skipped and counted', () => {
  const R = F.importFocus([file(AZ)]);
  assert.equal(R.length, 2);
  const [h100, h200] = R;
  assert.equal(h100.gpuType, 'H100'); assert.equal(h100.instanceType, 'Standard_ND96isr_H100_v5');
  assert.equal(h100.gpus, 8); assert.equal(h100.purchase, 'committed'); assert.equal(h100.provider, 'azure');
  assert.equal(h100.rate, 1440 / 192, 'EffectiveCost (the amortized reservation) per GPU-hour, not BilledCost 0');
  assert.equal(h100.cluster, 'aks-eastus2', 'a cluster tag wins'); assert.deepEqual(h100.labels, { team: 'search', org: 'ai-platform', cluster: 'aks-eastus2' });
  assert.equal(h200.gpuType, 'H200'); assert.equal(gpuH(h200), 80, '10 instance-hours of an 8-GPU VM'); assert.equal(h200.purchase, 'on-demand');
  assert.deepEqual(R.summary.skipped, { notUsage: 2, notCompute: 1, notGpu: 1, noPeriod: 0, noHours: 0 });
  assert.deepEqual(R.summary.typesFrom, { x_SkuDetails: 1, 'SkuPriceDetails.InstanceType': 1 });
  assert.deepEqual(R.summary.bySubcategory, { 'Virtual Machines': 272 });
});

test('the neocloud example: FOCUS 1.5 Bare Metal GPU-hours are counted and reported apart from Virtual Machines', () => {
  const R = F.importFocus([file(NEO)]);
  assert.equal(R.length, 3);
  assert.deepEqual(R.summary.bySubcategory, { 'Bare Metal': 384, 'Virtual Machines': 6 });
  assert.equal(R.summary.unknownGpuType, 3, 'the provider\'s own instance names are not in the registry: GpuCount counts them, the type stays unknown');
  assert.ok(R.every(r => r.gpuType === undefined && r.provider === 'examplecloud'));
  const b200 = R.find(r => r.node === 'bm-b200-0001');
  assert.equal(gpuH(b200), 192, 'GPU-Hours are GPU-hours, not instance-hours × GpuCount'); assert.equal(b200.purchase, 'committed'); assert.equal(b200.rate, 3);
  assert.equal(R.find(r => r.node === 'vm-l40s-spot-3').purchase, 'spot', 'PricingCategory Dynamic');
  assert.deepEqual(R.summary.skipped, { notUsage: 1, notCompute: 0, notGpu: 1, noPeriod: 0, noHours: 0 }, 'the CPU server and the Credit');
  assert.match(F.summaryText({ ...R.summary, files: ['x'] }), /Bare Metal 384 GPU-h[\s\S]*not in "Virtual Machines"[\s\S]*3 record\(s\) with a GPU count but no GPU type/);
});

test('--gpu-type: one type for every untyped row, or per instance type; the registry still wins', () => {
  const all = F.importFocus([file(NEO)], { gpuType: 'H100' });
  assert.ok(all.every(r => r.gpuType === 'H100')); assert.equal(all.summary.unknownGpuType, 0);
  const per = F.importFocus([file(NEO), file(AZ)], { gpuType: 'gpu-h100-sxm-8x=H100,GPU-B200-8X=B200' });
  assert.deepEqual(per.map(r => r.gpuType ?? null), ['H100', 'B200', null, 'H100', 'H200']);
  assert.throws(() => F.gpuTypeOption('H100,B200'), /one GPU type, or INSTANCE=TYPE/);
  assert.throws(() => F.gpuTypeOption('a=,b=B200'), /INSTANCE=TYPE/);
});

test('every place the instance type can be: SkuPriceDetails values, ResourceType, SkuMeter, x_SkuMeterName', () => {
  const spd = { SkuPriceDetails: { x_Size: 'p5.48xlarge' } };
  assert.equal(one(spd)[0].gpuType, 'H100'); assert.equal(one(spd).summary.typesFrom.SkuPriceDetails, 1);
  assert.equal(one({ SkuPriceDetails: null, ResourceType: 'a3-highgpu-8g' })[0].gpuType, 'H100');
  assert.equal(one({ SkuPriceDetails: '', SkuMeter: 'Standard_ND96isr_MI300X_v5' })[0].gpuType, 'MI300X');
  assert.equal(one({ SkuPriceDetails: null, x_SkuMeterName: 'g6e.xlarge' })[0].gpuType, 'L40S');
  assert.equal(one({ SkuPriceDetails: null, x_SkuDetails: '{"nested":{"list":["x","p4d.24xlarge"]}}' })[0].gpuType, 'A100-40GB');
  // an unknown declared InstanceType does not hide a known one elsewhere
  assert.equal(one({ SkuPriceDetails: { InstanceType: 'mystery' }, x_SkuMeterName: 'p5.48xlarge' })[0].instanceType, 'p5.48xlarge');
});

test('SkuPriceDetails as a JSON string or an object; malformed JSON is counted, not fatal', () => {
  assert.equal(one({ SkuPriceDetails: '{"InstanceType":"Standard_ND96isr_H100_v5"}' })[0].gpus, 8);
  const bad = one({ SkuPriceDetails: '{"InstanceType":', ResourceType: 'p5.48xlarge' });
  assert.equal(bad.length, 1); assert.equal(bad.summary.badSkuPriceDetails, 1);
  const none = one({ SkuPriceDetails: '[1,2]' });
  assert.equal(none.length, 0); assert.equal(none.summary.skipped.notGpu, 1); assert.equal(none.summary.badSkuPriceDetails, 1);
  assert.equal(one({ SkuPriceDetails: { GpuCount: '4' } })[0].gpus, 4, 'GpuCount as a string');
  assert.equal(one({ SkuPriceDetails: { InstanceType: 'Standard_ND96isr_H100_v5', GpuCount: 2 } })[0].gpus, 8, 'the registry\'s count wins over GpuCount');
});

test('hours: hour units, GPU-hours, and one instance over the period for any other unit', () => {
  for (const u of ['Hours', 'hour', 'HRS', 'hr', '1 Hour']) assert.equal(gpuH(one({ ConsumedUnit: u, ConsumedQuantity: 2, ChargePeriodEnd: '2026-12-01T02:00:00Z' })[0]), 16, u);
  assert.equal(gpuH(one({ ConsumedUnit: 'GPU Hours', ConsumedQuantity: 3 })[0]), 3);
  const other = one({ ConsumedUnit: 'Seconds', ConsumedQuantity: 3600 });
  assert.equal(gpuH(other[0]), 8); assert.equal(other.summary.assumedOneInstance, 1);
  assert.equal(one({ ConsumedUnit: '', ConsumedQuantity: '' }).summary.assumedOneInstance, 1, 'a blank unit');
  assert.equal(one({ ConsumedQuantity: 0 }).summary.skipped.noHours, 1);
  assert.equal(one({ ConsumedQuantity: -1 }).summary.skipped.noHours, 1, 'a correction');
  assert.equal(one({ ConsumedQuantity: '' }).summary.skipped.noHours, 1, 'an hour unit with no quantity');
  assert.equal(one({ ChargePeriodEnd: '' }).summary.skipped.noPeriod, 1);
  assert.equal(one({ ChargePeriodEnd: '2026-12-01T00:00:00Z' }).summary.skipped.noPeriod, 1);
  assert.equal(one({ ChargePeriodStart: 'not a date' }).summary.skipped.noPeriod, 1);
  assert.equal(one({ ChargePeriodStart: '2026-12-01 00:00:00 UTC', ChargePeriodEnd: '2026-12-01 01:00:00' })[0].start, Date.UTC(2026, 11, 1) / 1000);
});

test('cost: effective by default, billed on request; zero, negative and missing costs', () => {
  assert.equal(one()[0].rate, 60 / 8); assert.equal(one({}, { cost: 'billed' })[0].rate, 98 / 8);
  assert.throws(() => one({}, { cost: 'list' }), /--cost billed or effective/);
  assert.equal(one({ EffectiveCost: 0 })[0].rate, 0, 'a fully covered hour costs 0');
  const neg = one({ EffectiveCost: -5 });
  assert.equal(neg[0].rate, undefined); assert.equal(neg[0].billed, -5); assert.equal(neg.summary.negativeCost, 1);
  const none = one({ EffectiveCost: '' });
  assert.equal(none[0].rate, undefined); assert.equal(none.summary.noCost, 1, 'priced by the rate card');
});

test('which rows: Usage and Compute only, any subcategory, case-insensitive; purchase classes', () => {
  assert.equal(one({ ChargeCategory: 'usage', ServiceCategory: 'compute' }).length, 1);
  for (const c of ['Purchase', 'Tax', 'Credit', 'Adjustment', '']) assert.equal(one({ ChargeCategory: c }).summary.skipped.notUsage, 1, c);
  assert.equal(one({ ServiceCategory: 'AI and Machine Learning' }).summary.skipped.notCompute, 1);
  for (const s of ['Bare Metal', 'Containers', 'Other (Compute)', '']) assert.equal(one({ ServiceSubcategory: s }).length, 1, s);
  assert.deepEqual(one({ ServiceSubcategory: undefined }).summary.bySubcategory, { '(none)': 8 });
  assert.equal(one({ PricingCategory: 'Committed' })[0].purchase, 'committed');
  assert.equal(one({ CommitmentDiscountId: 'sp-1' })[0].purchase, 'committed');
  assert.equal(one({ PricingCategory: 'Dynamic' })[0].purchase, 'spot');
  assert.equal(one({ PricingCategory: 'Standard' })[0].purchase, 'on-demand');
});

test('missing columns, blank cells and odd rows do not throw', () => {
  assert.equal(F.focusUsage([{}, null, 'x', { ChargeCategory: 'Usage' }]).summary.rows, 4);
  const r = one({ ResourceId: '', Tags: 'not json', RegionId: '', ServiceProviderName: '', SubAccountId: '' })[0];
  assert.deepEqual(r.labels, {}); assert.equal(r.region, undefined); assert.equal(r.node, undefined); assert.equal(r.provider, 'azure');
  assert.match(r.id, /^Standard_ND96isr_H100_v5@/);
  assert.equal(one({ SkuPriceDetails: { GpuCount: 1 }, ServiceProviderName: '', ProviderName: 'OldName' })[0].provider, 'oldname', 'the pre-1.3 ProviderName');
});

test('ids: two rows of one resource and hour, and the same file read twice, keep their own ids', () => {
  const two = F.focusUsage([row({ PricingCategory: 'Committed' }), row()]);
  assert.deepEqual(two.map(r => r.id.replace(/^vm-1@\d+/, '')), ['', '#2']);
  const twice = F.importFocus([file(AZ), file(AZ)]);
  assert.equal(new Set(twice.map(r => r.id)).size, 4);
});

test('CSV with a BOM, JSON arrays and JSON lines', () => {
  const csv = fs.readFileSync(AZ, 'utf8');
  assert.equal(F.importFocus([{ name: 'bom.csv', text: '\uFEFF' + csv }]).length, 2);
  const rows = [row(), row({ ResourceId: 'vm-2' })];
  assert.equal(F.importFocus([{ name: 'a.json', text: JSON.stringify(rows) }]).length, 2);
  assert.equal(F.importFocus([{ name: 'a.jsonl', text: rows.map(x => JSON.stringify(x)).join('\n') }]).length, 2);
  assert.throws(() => F.importFocus([{ name: 'a.json', text: '[{' }]), /a\.json/);
});

test('CLI: several files, a summary, and records that feed gpu-ledger report end to end', () => {
  const out = tmp();
  const r = run('import', 'focus', '--bill', `${AZ},${NEO}`, '--gpu-type', 'gpu-h100-sxm-8x=H100,gpu-b200-8x=B200,gpu-l40s-1x=L40S', '--out', out);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /5 GPU usage record\(s\) from 11 row\(s\) in 2 file\(s\)/);
  assert.match(r.stderr, /Bare Metal 384 GPU-h, Virtual Machines 278 GPU-h/);
  assert.match(r.stdout, /5 usage record\(s\), 662 GPU-h/);
  const rep = run('report', '--usage', out, '--by', 'team', '--now', '2026-12-03', '--json');
  assert.equal(rep.status, 0, rep.stderr);
  const j = JSON.parse(rep.stdout);
  assert.equal(Math.round(j.totals.alloc / 3600), 662);
  const search = j.groups.find(g => g.key.team === 'search');
  assert.equal(Math.round(search.cost), 1440, 'priced at what the bill says');
  const js = run('import', 'focus', '--bill', NEO, '--out', tmp(), '--json');
  assert.equal(js.status, 0, js.stderr);
  const s = JSON.parse(js.stdout);
  assert.equal(s.records, 3); assert.equal(s.summary.unknownGpuType, 3); assert.deepEqual(s.summary.bySubcategory, { 'Bare Metal': 384, 'Virtual Machines': 6 });
});

test('CLI: the file as an argument, and refusals', () => {
  assert.equal(run('import', 'focus', NEO, '--out', tmp()).status, 0);
  const none = run('import', 'focus', '--out', tmp());
  assert.notEqual(none.status, 0); assert.match(none.stderr, /needs --bill/);
  const noOut = run('import', 'focus', '--bill', NEO);
  assert.notEqual(noOut.status, 0); assert.match(noOut.stderr, /--out/);
  const bad = run('import', 'focus', '--bill', NEO, '--out', tmp(), '--bils', 'x');
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /unknown flag --bils/);
  const cost = run('import', 'focus', '--bill', NEO, '--out', tmp(), '--cost', 'list');
  assert.notEqual(cost.status, 0); assert.match(cost.stderr, /--cost billed or effective/);
  assert.match(run('--help').stdout, /gpu-ledger import focus --bill FILE\[,FILE\]/);
});
