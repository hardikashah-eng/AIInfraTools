import { test } from 'node:test';
import assert from 'node:assert/strict';
import { economics, compareEconomics } from '../gpu-ledger/src/enterprise-economics.mjs';
import { maintenance } from '../gpu-health/src/maintenance.mjs';

const manifest = () => ({ from: 0, to: 3600, currency: 'USD', disjointScopes: true, scopes: [{
  id: 'engineering', team: 'platform', workload: 'coding', capacityComplete: true, apiOnly: true, apiFrom: 0, apiTo: 3600,
  gpu: { from: 0, to: 3600, currency: 'USD', totals: { cost: 100, wasted: 20, alloc: 36000, useful: 25200, idle: 7200, lost: 3600 },
    coverage: { priced: 1, utilization: 1 }, unallocated: [{ cost: 10 }] },
  api: { pricing: { currency: 'USD' }, totals: { cost: 40, avoidableCost: 8, calls: 100, pricedCalls: 100, unpricedCalls: 0 } },
  outcomes: { successes: 90, failures: 10, unknown: 0 }, invoiceUsd: 150
}] });
test('unified economics preserves distinct costs and GPU seconds conversion', () => {
  const r = economics(manifest());
  assert.equal(r.totalCostUsd, 150);
  assert.equal(r.costPerSuccessUsd, 150 / 90);
  assert.equal(r.modeledOpportunityUpperBoundUsd, 38);
  assert.equal(r.scopes[0].gpuHours.allocated, 10);
  assert.equal(r.scopes[0].reconciliation, 'PASS');
  assert.equal(r.realizedSavingsUsd, null);
});
test('double counting and mismatched scope rejected', () => {
  const m = manifest(); m.scopes[0].api.gpu = { priced: 1 };
  assert.throws(() => economics(m), /API-only/);
  delete m.scopes[0].api.gpu; m.scopes[0].gpu.to = 3500;
  assert.throws(() => economics(m), /period/);
});
test('incomplete cost and outcome data never imply cheap success', () => {
  const m = manifest(); m.scopes[0].gpu.coverage.utilization = .6;
  assert.equal(economics(m).costPerSuccessUsd, null);
  assert.equal(economics(m).scopes[0].reconciliation, 'INCOMPLETE');
  m.scopes[0].gpu.coverage.utilization = 1; m.scopes[0].outcomes.unknown = 1;
  assert.equal(economics(m).costPerSuccessUsd, null);
});
test('comparison gates quality and matched population, never claims cash savings', () => {
  const b = economics(manifest()), m = manifest(); m.scopes[0].api.totals.cost = 20;
  const c = economics(m);
  assert.equal(compareEconomics(b, c).verdict, 'NOT_VERIFIED');
  const r = compareEconomics(b, c, { matchedCohort: true, sloPassed: true });
  assert.equal(r.verdict, 'COMPARABLE');
  assert.ok(Math.abs(r.normalizedCostReductionUsd - 20) < 1e-8);
  m.scopes[0].outcomes.successes = 80; m.scopes[0].outcomes.failures = 20;
  assert.equal(compareEconomics(b, economics(m), { matchedCohort: true, sloPassed: true }).verdict, 'NOT_VERIFIED');
});
const now = 8 * 3600;
const dataset = () => Array.from({ length: 48 }, (_, i) => [0, 1, 2].map(gpu => ({
  t: i * 600, site: 'lab', node: 'n1', gpu, uuid: 'GPU-' + gpu, sku: 'A100', job: 'job1', powerW: 250,
  memUsedGB: 39, memTotalGB: 40, tempC: gpu === 0 ? 82 : 65, memTempC: gpu === 0 ? 92 : 75,
  eccSbeTotal: gpu === 0 ? 4 * i : 0, eccDbeTotal: 0
}))).flat();
const event = (id, gpu = 0) => ({ id, t: 20000, kind: 'collective-timeout', site: 'lab', node: 'n1', gpu, uuid: 'GPU-' + gpu, attribution: 'device-evidence', evidenceRef: 'lab:' + id });
test('persistent thermal and ECC evidence ranks a device while memory alone is not a hardware fault', () => {
  const r = maintenance(dataset(), [event('one'), event('two'), { ...event('three', 1), attribution: 'unknown' }], { now, hours: 8 });
  assert.equal(r.devices[0].uuid, 'GPU-0');
  assert.equal(r.devices[0].risk, 'high');
  assert.equal(r.devices[0].ncclCorrelatedEvents.length, 2);
  assert.equal(r.totals.ambiguousNccl, 1);
  assert.equal(r.devices.find(x => x.uuid === 'GPU-1').risk, 'no-persistent-signal');
  assert.equal(r.totals.memoryPressure, 3);
});
test('counter reset is not ECC fault; uncorrectable delta is explicit', () => {
  const a = dataset().filter(s => s.gpu === 1);
  a.forEach((s, i) => { s.eccSbeTotal = i < 24 ? 100 : 0; });
  let r = maintenance(a, [], { now, hours: 8 }).devices[0];
  assert.equal(r.correctedEcc.delta, 0);
  assert.equal(r.correctedEcc.resets, 1);
  a.at(-1).eccDbeTotal = 1;
  r = maintenance(a, [], { now, hours: 8 }).devices[0];
  assert.equal(r.risk, 'confirmed-hardware-fault-signal');
});
test('missing and duplicate samples do not imply healthy device', () => {
  const a = dataset().filter(s => s.t < 3600);
  assert.equal(maintenance(a, [], { now, hours: 8 }).devices[0].risk, 'insufficient-telemetry');
  assert.throws(() => maintenance([...a, a[0]], [], { now, hours: 8 }), /duplicate/);
});

test('mixed outcome units cannot produce a pooled unit cost', () => {
  const m = manifest(), b = structuredClone(m.scopes[0]); b.id = 'report'; b.workload = 'report';
  m.scopes.push(b);
  const r = economics(m);
  assert.equal(r.costPerSuccessUsd, null);
  assert.equal(r.comparableOutcomeUnits, false);
  assert.equal(r.scopes[0].costPerSuccessUsd, 150 / 90);
  assert.equal(compareEconomics(r, r, { matchedCohort: true, sloPassed: true }).verdict, 'SCOPES_COMPARABLE');
});
test('no thermal or ECC measurements is partial, not healthy', () => {
  const a = dataset().map(s => { const x = { ...s }; delete x.tempC; delete x.memTempC; delete x.eccSbeTotal; return x; });
  const r = maintenance(a, [], { now, hours: 8 });
  assert.equal(r.totals.insufficientTelemetry, 3);
  assert.equal(r.devices[0].score, null);
});
test('recurrence is separate from a proven lifecycle failure', () => {
  const a = dataset().filter(s => s.gpu === 0);
  let count = 0;
  a.forEach((s, i) => { if (i < 12 || i >= 24 && i < 36) count += 4; s.eccSbeTotal = count; });
  const r = maintenance(a, [], { now, hours: 8 }).devices[0];
  assert.equal(r.recurrence.correctedEccEpisodes, 2);
  assert.equal(r.flakinessScreen, 'recurrent-warning-candidate');
  assert.notEqual(r.risk, 'confirmed-hardware-fault-signal');
});
