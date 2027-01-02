import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { samplesFromExporter } from '../src/ingest.mjs';
import { migSummary, capacityOf } from '../src/mig.mjs';

const MIG = fs.readFileSync(new URL('./fixtures/mig/a100-mig.prom', import.meta.url), 'utf8');

// one GPU's sample at time t: instances as [id, profile, job?]
const sample = (t, gpu, insts, node = 'n1') => ({
  t, node, gpu, sku: 'A100-SXM4-40GB',
  mig: insts.map(([id, profile, job]) => ({ id, profile, ...(job ? { job } : {}) })),
});

test('capacity counts the instances in each GPU\'s last sample: held and free, by profile', () => {
  const samples = [
    sample(100, '0', [['1', '1g.5gb', 'a'], ['2', '1g.5gb'], ['3', '2g.10gb']]),
    sample(160, '0', [['1', '1g.5gb', 'a'], ['2', '1g.5gb', 'b'], ['3', '2g.10gb']]),
    sample(100, '1', [['1', '3g.20gb']]),
    sample(160, '1', [['1', '3g.20gb']]),
  ];
  const m = migSummary(samples, {});
  assert.deepEqual(m.capacity, {
    gpus: 2, gpusWithFree: 2, instances: 4, held: 2, free: 2,
    byProfile: [
      { profile: '1g.5gb', instances: 2, held: 2, free: 0 },
      { profile: '2g.10gb', instances: 1, held: 0, free: 1 },
      { profile: '3g.20gb', instances: 1, held: 0, free: 1 },
    ],
  });
});

test('a GPU whose last sample carries no instances is left out of capacity', () => {
  const samples = [
    sample(100, '0', [['1', '1g.5gb']]),
    { t: 160, node: 'n1', gpu: '0', sku: 'A100-SXM4-40GB' }, // the exporter stopped publishing instance series
  ];
  const m = migSummary(samples, {});
  assert.equal(m.capacity.gpus, 0);
  assert.equal(m.capacity.free, 0);
  assert.ok(m.findings.some(f => f.rule === 'no-instance-data'), 'the finding still says why');
});

test('the capacity snapshot uses the latest sample, not an average over the window', () => {
  const samples = [
    sample(100, '0', [['1', '1g.5gb'], ['2', '1g.5gb']]),
    sample(160, '0', [['1', '1g.5gb', 'a'], ['2', '1g.5gb', 'b']]),
  ];
  const c = migSummary(samples, {}).capacity;
  assert.equal(c.free, 0);
  assert.equal(c.held, 2);
  assert.equal(c.gpusWithFree, 0);
});

test('a GPU with no free instance is counted, but not in gpusWithFree', () => {
  const c = capacityOf(new Map([['n1/0', { samples: [sample(1, '0', [['1', '7g.40gb', 'x']])] }]]));
  assert.deepEqual(c, { gpus: 1, gpusWithFree: 0, instances: 1, held: 1, free: 0, byProfile: [{ profile: '7g.40gb', instances: 1, held: 1, free: 0 }] });
});

test('an instance with no profile is grouped under "?" rather than dropped', () => {
  const c = capacityOf(new Map([['n1/0', { samples: [sample(1, '0', [['1', undefined]])] }]]));
  assert.equal(c.byProfile[0].profile, '?');
  assert.equal(c.free, 1);
});

test('the a100 fixture gives one GPU with three instances, one held, and a capacity that agrees with them', () => {
  const [g] = samplesFromExporter(MIG, { t: 1000 });
  const m = migSummary([g], {});
  assert.equal(m.capacity.gpus, 1);
  assert.equal(m.capacity.instances, 3);
  assert.equal(m.capacity.held, 2, 'instances 2 and 13 carry a job in the fixture');
  assert.equal(m.capacity.free, 1, 'instance 5 carries none');
  assert.deepEqual(m.capacity.byProfile.map(p => p.profile), ['1g.5gb', '2g.10gb', '3g.20gb']);
});

test('no MIG at all gives an empty capacity, not an error', () => {
  const m = migSummary([], {});
  assert.deepEqual(m.capacity, { gpus: 0, gpusWithFree: 0, instances: 0, held: 0, free: 0, byProfile: [] });
});
