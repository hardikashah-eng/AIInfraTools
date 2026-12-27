// A tenant page never rounds an availability up onto 100 % or onto a target it missed. It printed `toFixed(3)` at
// 99.9 % and up, so a tenant that lost 0.6 of 144,000 GPU-hours to the provider (99.99958 %) read "Availability
// 100.000%" beside "Lost to failures on our side | 1", and 99.8996 % against a 99.9 % target read "99.90% against a
// 99.9% target: missed". In --json, availability (six decimals) read 1 for a loss of 0.02 GPU-hours in 144,000.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { openStore } from '../src/store.mjs';
import { parseTenants, tenantReport, tenantMarkdown } from '../src/tenant-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const T0 = Date.UTC(2026, 10, 1) / 1000, H = 3600;
const dev = (node, n) => Array.from({ length: n }, (_, i) => ({ node, gpu: String(i) }));

// 200 GPUs for 720 h (144,000 GPU-hours) that finish, and one GPU whose only attempt dies on a device fault after
// `lostH` hours with no step records, so the whole attempt is the provider's loss: 1 − lostH / (144,000 + lostH)
function fill(s, lostH) {
  s.append('placement', [
    { t: T0, job: 'big', class: 'training', namespace: 'acme', start: T0, end: T0 + 720 * H, devices: dev('n1', 200) },
    { t: T0, job: 'blip', class: 'training', namespace: 'acme', start: T0, end: T0 + lostH * H, devices: dev('n2', 1) },
  ]);
  s.append('job', [{ t: T0 + 720 * H, job: 'big', status: 'ok' }, { t: T0 + lostH * H, job: 'blip', status: 'failed', cause: 'device' }]);
  return s;
}
const tenantsJson = sla => JSON.stringify([{ name: 'acme', scope: { namespaces: ['acme'] }, bill: 10000, ...(sla ? { sla } : {}) }]);
function report(lostH, sla) {
  const s = fill(new MemStore(), lostH);
  const r = tenantReport(s, { from: T0, to: T0 + 721 * H, tenants: parseTenants(tenantsJson(sla)) });
  return { t: r.tenants[0], md: tenantMarkdown(r.tenants[0], r.window) };
}

test('GPU-hours lost to the provider never read as 100.000% availability', () => {
  const { t, md } = report(0.6, { target: 99.9 });
  assert.equal(t.gpuHours.lost.provider, 0.6);
  assert.equal(t.availability, 0.999996); // 1 − 0.6 / 144,000.6 = 0.99999583
  assert.match(md, /\*\*Availability 99\.999%\*\* against a 99\.9% target: met/);
  assert.doesNotMatch(md, /Availability 100\.000%/);
  assert.match(md, /Lost to failures on our side \(device, infrastructure\) \| 1 \|/);
});

test('without an SLA too, a loss under 0.0005 % is 99.999%, not 100.000%', () => {
  const { md } = report(0.3);
  assert.match(md, /\*\*Availability 99\.999%\*\*\. 144,000 GPU-hours/);
});

test('--json: an availability under 1 is not rounded up to 1 at six decimals', () => {
  const { t, md } = report(0.02, { target: 99.9 }); // 1 − 0.02 / 144,000.02 = 0.99999986
  assert.equal(t.availability, 0.999999);
  assert.equal(t.sla.met, true);
  assert.match(md, /\*\*Availability 99\.999%\*\*/);
});

test('an availability just under a target is not rounded up onto it on the page', () => {
  const { t, md } = report(144.73, { target: 99.9, credits: [{ below: 99.9, percent: 10 }] }); // 99.89959 %
  assert.equal(t.availability, 0.998996);
  assert.equal(t.sla.met, false);
  assert.equal(t.sla.creditPercent, 10);
  assert.match(md, /\*\*Availability 99\.89%\*\* against a 99\.9% target: missed/);
});

test('a target with more decimals than the page shows is read at its own decimals', () => {
  const met = report(0.02, { target: 99.9999 }), missed = report(0.3, { target: 99.9999 });
  assert.equal(met.t.sla.met, true);
  assert.match(met.md, /\*\*Availability 99\.9999%\*\* against a 99\.9999% target: met/);
  assert.equal(missed.t.sla.met, false); // 1 − 0.3 / 144,000.3 = 99.99979 %
  assert.match(missed.md, /\*\*Availability 99\.9998%\*\* against a 99\.9999% target: missed/);
});

test('no loss is still 100.000%, and values away from 100 % and the target round as before', () => {
  const s = new MemStore();
  s.append('placement', [{ t: T0, job: 'big', class: 'training', namespace: 'acme', start: T0, end: T0 + 10 * H, devices: dev('n1', 8) }]);
  s.append('job', [{ t: T0 + 10 * H, job: 'big', status: 'ok' }]);
  const r = tenantReport(s, { from: T0, to: T0 + 11 * H, tenants: parseTenants(tenantsJson({ target: 99.5 })) });
  assert.equal(r.tenants[0].availability, 1);
  assert.match(tenantMarkdown(r.tenants[0], r.window), /\*\*Availability 100\.000%\*\* against a 99\.5% target: met/);
  // 1 − 1.7 / 144,001.7 = 99.99882 % rounds to the nearest 99.999 %, not down to 99.998 %
  assert.match(report(1.7, { target: 99.5 }).md, /\*\*Availability 99\.999%\*\*/);
});

test('CLI: fleetops tenant-report on a store with a sliver of provider loss', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-round-')), store = path.join(dir, 'store'), tf = path.join(dir, 'tenants.json');
  try {
    const ds = fill(await openStore(store), 0.6);
    if (ds.flush) await ds.flush();
    fs.writeFileSync(tf, tenantsJson({ target: 99.9 }));
    const run = (...a) => spawnSync(process.execPath, [cli, 'tenant-report', '--month', '2026-11', '--tenants', tf, ...a, '--store', store], { encoding: 'utf8' });
    const md = run();
    assert.equal(md.status, 0, md.stderr);
    assert.match(md.stdout, /\*\*Availability 99\.999%\*\* against a 99\.9% target: met/);
    const j = run('--json');
    assert.equal(j.status, 0, j.stderr);
    assert.equal(JSON.parse(j.stdout).tenantReport.tenants[0].availability, 0.999996);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
