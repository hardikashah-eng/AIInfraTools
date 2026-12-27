import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { analyze } from '../src/analyze.mjs';
import { markdown } from '../src/report.mjs';

// `analyze --now T` reports on the window that ends at T. Health and the per-job stats already leave out samples after
// T; the fleet's effective-utilization figure and the telemetry-coverage table counted them too, so a replay of an
// earlier week averaged in what the GPUs did afterwards.
const cfg = loadConfig({});
const T0 = 1_797_000_000, now = T0 + 86400;
const jobs = [{ id: 'train-a', class: 'training', start: T0, gpus: [{ node: 'n1', gpu: '0' }, { node: 'n1', gpu: '1' }] }];

function samples() {
  const out = [];
  for (let t = T0; t <= T0 + 2 * 86400; t += 60) {
    const busy = t <= now; // 80% tensor-active up to --now, idle after it
    for (const gpu of ['0', '1']) out.push({ t, site: 's', node: 'n1', gpu, vendor: 'nvidia', kind: 'gpu', sku: 'H200',
      tensor: busy ? 0.8 : 0, sm: busy ? 0.9 : 0, dram: busy ? 0.5 : 0, memUsedGB: 100, memTotalGB: 141, tempC: 50, powerW: 500 });
    // a node of another vendor that only starts reporting after --now
    if (t > now) out.push({ t, site: 's', node: 'n9', gpu: '0', vendor: 'amd', kind: 'gpu', sku: 'MI300X', sm: 0.5, dram: 0.3, memUsedGB: 50, memTotalGB: 192, tempC: 50, powerW: 400 });
  }
  return out;
}

test('effective utilization counts only samples inside the window that ends at --now', () => {
  const a = analyze({ samples: samples(), jobs, cfg, now, windowDays: 7 });
  assert.equal(a.summary.window.to, now);
  assert.equal(a.jobUsage[0].effP50, 0.8);
  assert.ok(Math.abs(a.summary.effectiveUtil - 0.8) < 1e-9, `effectiveUtil ${a.summary.effectiveUtil}, want 0.8`);
  assert.match(markdown(a, []), /\| \*\*\$0\/week\*\* \| 0\.0 \| 80% \|/);
});

test('telemetry coverage lists only the devices that reported inside the window', () => {
  const a = analyze({ samples: samples(), jobs, cfg, now, windowDays: 7 });
  assert.deepEqual(a.coverage.map(c => [c.vendor, c.devices]), [['nvidia', 2]]);
});

test('without --now the window ends at the last sample and every sample in it counts', () => {
  const a = analyze({ samples: samples(), jobs, cfg, windowDays: 7 });
  assert.equal(a.summary.window.to, T0 + 2 * 86400);
  assert.ok(a.summary.effectiveUtil > 0.39 && a.summary.effectiveUtil < 0.41, `effectiveUtil ${a.summary.effectiveUtil}`);
  assert.deepEqual(a.coverage.map(c => [c.vendor, c.devices]).sort(), [['amd', 1], ['nvidia', 2]]);
});
