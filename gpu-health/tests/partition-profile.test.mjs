import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rightSize, recommend } from '../src/savings.mjs';
import { partitionPlan } from '../src/fragmentation.mjs';
import { loadConfig } from '../src/config.mjs';
import { suggest } from '../src/actions.mjs';

test('A100 half-memory partitions are not interchangeable compute profiles', () => {
  // NVIDIA A100 3g.20gb = 3/7 SM and 4g.20gb = 4/7 SM; both 4/8 memory.
  // Two 49% jobs each need 4g, of which only one fits per GPU.
  const cfg = loadConfig({ efficiency: { headroom: 1 }, savings: { minWeeklySavings: 0 } });
  const jobs = ['a', 'b'].map((id, i) => ({ job: { id, class: 'inference' },
    sku: 'A100-SXM4-40GB', gpus: [{ node: 'n', gpu: String(i) }], cls: 'underused',
    st: { memPeakGB: 16, memTotalGB: 40, effP95: 0.49, effP50: 0.2, dramP95: 0.1, hours: 168 } }));
  assert.equal(rightSize(jobs[0], cfg).target, 0.5);
  const recs = recommend(jobs, [], cfg, { from: 0, to: 168 * 3600 });
  assert.equal(recs.length, 2);
  assert.ok(recs.every(r => r.placementStatus === 'unverified' && r.gpusFreed === 0 && r.weekly === 0));
  const plan = partitionPlan(recs, cfg.partitions);
  assert.equal(plan[0].estimatedGpusNeeded, 1);
  assert.equal(plan[0].gpusNeeded, null);
  assert.equal(plan[0].placementStatus, 'unverified');
  const actions = suggest({ jobs: jobs.map(x => x.job), health: { gpus: {} }, risk: [], recommendations: recs, partitionPlan: plan }, cfg);
  assert.equal(actions.length, 0);
});
