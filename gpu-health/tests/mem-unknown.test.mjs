import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { analyzeJobs } from '../src/efficiency.mjs';
import { rightSize, recommend } from '../src/savings.mjs';

// Collectors that export the device's total memory but not its usage (no DCGM_FI_DEV_FB_USED, say) leave the job's
// peak memory unknown. Unknown is not 0 GB: sizing on 0 would shrink a job onto a slice its memory may not fit in.
const cfg = loadConfig({ pricePerGpuHour: { H100: 3 } });
const T0 = 1_700_000_000, window = { from: T0, to: T0 + 24 * 3600 };
const jobs = [{ id: 'j1', class: 'inference', start: T0, gpus: [{ node: 'n1', gpu: 0 }, { node: 'n1', gpu: 1 }] }];
function samples(used = {}) {
  const out = [];
  for (let i = 0; i < 24 * 60; i++) for (const g of [0, 1]) {
    out.push({ t: T0 + i * 60, site: 's', node: 'n1', gpu: g, vendor: 'nvidia', kind: 'gpu', sku: 'H100', sm: 0.1, tensor: 0.05, dram: 0.05, memTotalGB: 80,
      ...(used[g] != null ? { memUsedGB: used[g] } : {}) });
  }
  return out;
}

test('no GPU reports memory use: peak memory is null, not 0', () => {
  const [js] = analyzeJobs(samples(), jobs, cfg, window);
  assert.equal(js.st.memTotalGB, 80);
  assert.equal(js.st.memPeakGB, null);
  assert.equal(js.st.memSource, 'none');
});

test('unknown memory: right-sizing keeps the whole GPU and recommends no partition', () => {
  const [js] = analyzeJobs(samples(), jobs, cfg, window);
  const rs = rightSize(js, cfg);
  assert.equal(rs.memFrac, 1);
  assert.equal(rs.target, 2);
  const recs = recommend([js], [], cfg, window);
  assert.deepEqual(recs.map(r => r.lever), []);
  for (const r of recs) assert.doesNotMatch(r.text, /peak memory 0\.0/);
});

test('one GPU reports memory use: the job peak is that GPU\'s, and sizing uses it', () => {
  const [js] = analyzeJobs(samples({ 1: 4 }), jobs, cfg, window);
  assert.equal(js.st.memPeakGB, 4);
  const [rec] = recommend([js], [], cfg, window);
  assert.equal(rec.lever, 'partition');
  assert.match(rec.text, /peak memory 4\.0 of 80 GB per GPU/);
});
