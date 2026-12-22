// The SLA target and the credit tiers are judged on the unrounded availability: rounded to 4 decimals first, an
// availability of 99.9451 % read as 99.95 %, met a 99.95 % target and owed no credit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import { parseTenants, tenantReport, tenantMarkdown } from '../src/tenant-report.mjs';

const T0 = Date.UTC(2026, 10, 1) / 1000, H = 3600;
const dev = (node, n) => Array.from({ length: n }, (_, i) => ({ node, gpu: String(i) }));

// 10 GPUs for 1,000 h that finish, and one GPU whose only attempt dies on a device fault after `lostH` hours (no step
// records, so the whole attempt is lost): availability = 1 − lostH / (10,000 + lostH)
function report(lostH, sla) {
  const s = new MemStore();
  s.append('placement', [
    { t: T0, job: 'long', class: 'training', namespace: 'acme', start: T0, end: T0 + 1000 * H, devices: dev('n1', 10) },
    { t: T0, job: 'blip', class: 'training', namespace: 'acme', start: T0, end: T0 + lostH * H, devices: dev('n2', 1) },
  ]);
  s.append('job', [{ t: T0 + 1000 * H, job: 'long', status: 'ok' }, { t: T0 + lostH * H, job: 'blip', status: 'failed', cause: 'device' }]);
  const tenants = parseTenants(JSON.stringify([{ name: 'acme', scope: { namespaces: ['acme'] }, bill: 1000, sla }]));
  const r = tenantReport(s, { from: T0, to: T0 + 1001 * H, tenants });
  return { t: r.tenants[0], md: tenantMarkdown(r.tenants[0], r.window) };
}

test('an availability just under the target is a miss, and the credit tier under it applies', () => {
  const { t, md } = report(5.49, { target: 99.95, credits: [{ below: 99.95, percent: 10 }] });
  const exact = 1 - 5.49 / 10005.49; // 0.99945131…
  assert.ok(exact * 100 < 99.95);
  assert.equal(t.sla.met, false);
  assert.equal(t.sla.creditPercent, 10);
  assert.equal(t.sla.credit, 100);
  assert.equal(t.availability, 0.999451);
  assert.match(md, /Availability 99\.945%\*\* against a 99\.95% target: missed/);
  assert.match(md, /Service credit: 10%\*\* of USD 1000\.00 = \*\*USD 100\.00/);
});

test('a credit tier is crossed by the unrounded value too, not only the target', () => {
  // 1 − 10.41 / 10,010.41 = 99.8960 %, rounded to 4 decimals 99.90 %: under the 99.9 % tier, not on it
  const { t } = report(10.41, { target: 99.95, credits: [{ below: 99.95, percent: 10 }, { below: 99.9, percent: 25 }] });
  assert.equal(t.sla.met, false);
  assert.equal(t.sla.creditPercent, 25);
  assert.equal(t.availability, 0.99896);
});

test('at or above the target is still met, with no credit', () => {
  for (const lostH of [5, 4]) { // 1 − 5 / 10,005 = 99.9500 %; 1 − 4 / 10,004 = 99.9600 %
    const { t } = report(lostH, { target: 99.95, credits: [{ below: 99.95, percent: 10 }] });
    assert.equal(t.sla.met, true, `${lostH} h lost`);
    assert.equal(t.sla.creditPercent, 0);
    assert.equal(t.sla.credit, 0);
  }
});
