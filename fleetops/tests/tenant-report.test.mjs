import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { openStore } from '../src/store.mjs';
import * as Philly from '../src/adapters/philly.mjs';
import * as Detect from '../src/detect.mjs';
import * as RCA from '../src/rca.mjs';
import { parseTenants, tenantsByNamespace, tenantReport, tenantMarkdown } from '../src/tenant-report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const GOLDEN = path.join(here, 'fixtures', 'tenant-report', 'philly-week.md');
const T0 = Date.UTC(2026, 10, 1) / 1000, H = 3600;
const dev = (node, n) => Array.from({ length: n }, (_, i) => ({ node, gpu: String(i) }));

// Two tenants on one cluster. acme: a job whose first attempt died on a GPU fault (the provider's) after 10 h and
// whose second ran 10 h, plus a job that crashed on its own bug (the tenant's). globex: one attempt with no cause.
function fleet() {
  const s = new MemStore();
  s.append('placement', [
    { t: T0, job: 'train#1', class: 'training', namespace: 'acme', owner: 'ana', start: T0, end: T0 + 10 * H, devices: dev('n1', 8) },
    { t: T0 + 11 * H, job: 'train#2', class: 'training', namespace: 'acme', owner: 'ana', start: T0 + 11 * H, end: T0 + 21 * H, devices: dev('n2', 8) },
    { t: T0, job: 'eval', class: 'training', namespace: 'acme', owner: 'ana', start: T0, end: T0 + 5 * H, devices: dev('n3', 4) },
    { t: T0, job: 'secret-model', class: 'training', namespace: 'globex', owner: 'gil', start: T0, end: T0 + 20 * H, devices: dev('n4', 8) },
  ]);
  s.append('job', [
    { t: T0 + 10 * H, job: 'train#1', status: 'failed', cause: 'device' }, { t: T0 + 21 * H, job: 'train#2', status: 'ok' },
    { t: T0 + 5 * H, job: 'eval', status: 'failed', cause: 'app' }, { t: T0 + 20 * H, job: 'secret-model', status: 'failed', cause: 'unknown' },
  ]);
  // a fleet incident whose title names the other tenant: only its id, symptom, severity and cause category may show
  s.append('incident', [{ t: T0 + 10.5 * H, id: 'job-failures@x', incident: { symptom: 'job-failures', from: T0 + 9 * H, to: T0 + 10.5 * H, failures: 120 },
    hypotheses: [{ cause: 'hardware', title: 'Node n4 of namespace globex (secret-model) failing' }] }]);
  return s;
}
const TENANTS = JSON.stringify([
  { name: 'acme', scope: { namespaces: ['acme'] }, pricePerGpuHour: 2, sla: { target: 99.5, credits: [{ below: 99.5, percent: 10 }, { below: 99, percent: 30 }, { below: 95, percent: 100 }] } },
  { name: 'globex', scope: { namespaces: ['globex'] }, bill: 1000, sla: { target: 99, credits: [{ below: 99, percent: 25 }] } },
]);

test('by hand: lost GPU-hours go to whoever the job record names, availability and the credit follow from them', () => {
  const r = tenantReport(fleet(), { from: T0, to: T0 + 86400, tenants: parseTenants(TENANTS) });
  const [a, g] = r.tenants;
  assert.equal(a.gpuHours.allocated, 80 + 80 + 20);
  assert.deepEqual(a.gpuHours.lost, { provider: 80, tenant: 20, unknown: 0 });
  assert.deepEqual(a.failedAttempts, { provider: 1, tenant: 1, unknown: 0 });
  assert.equal(a.availability, 0.555556); // 1 − 80 / 180, to 6 decimals
  // the incident overlaps acme's failed attempt; its title (another tenant's name) is not carried
  assert.deepEqual(a.incidents.map(i => [i.id, i.cause, i.severity, i.failedAttempts]), [['job-failures@x', 'hardware', 'sev2', 1]]);
  assert.deepEqual(a.sla, { target: 99.5, met: false, creditPercent: 100, bill: 360, credit: 360, currency: 'USD', basis: 'allocated GPU-hours × pricePerGpuHour' });
  // no recorded cause: not the provider's, so the target is met and nothing is owed; the floor says what it could be
  assert.equal(g.availability, 1); assert.equal(g.availabilityIfUnknownIsProvider, 0);
  assert.equal(g.sla.met, true); assert.equal(g.sla.creditPercent, 0); assert.equal(g.sla.credit, 0); assert.equal(g.sla.bill, 1000);
  assert.deepEqual(g.incidents, [], 'globex had no failure inside the incident window');
  const md = tenantMarkdown(a, r.window);
  assert.match(md, /Availability 55\.56%\*\* against a 99\.5% target: missed/);
  assert.match(md, /Service credit: 100%\*\* of USD 360\.00 = \*\*USD 360\.00/);
  for (const other of ['globex', 'secret-model', 'gil', 'n4']) assert.ok(!md.includes(other), `acme's page names ${other}`);
});

test('a restart after a failure is put on the failure\'s cause; a tenant with nothing in the window gets a page that says so', () => {
  const s = fleet();
  // hourly steps: attempt 1 runs steps 1–9 with no checkpoint and hangs for its last hour; attempt 2 takes an hour to
  // its first step, then redoes them
  const st = (t, step, node) => ({ t: T0 + t * H, job: 'train', rank: 0, node, step, durS: H });
  s.append('step', [...Array.from({ length: 9 }, (_, i) => st(i + 1, i + 1, 'n1')), ...Array.from({ length: 9 }, (_, i) => st(13 + i, i + 1, 'n2'))]);
  const [a] = tenantReport(s, { from: T0, to: T0 + 86400, tenants: parseTenants(TENANTS) }).tenants;
  assert.ok(Math.abs(a.gpuHours.lost.provider - 88) < 0.5, `10 h lost and 1 h restart on 8 GPUs, both the GPU fault's: ${a.gpuHours.lost.provider}`);
  const r = tenantReport(s, { from: T0 + 30 * 86400, to: T0 + 31 * 86400, tenants: parseTenants(TENANTS) });
  assert.equal(r.tenants[0].availability, null); assert.equal(r.tenants[0].sla.met, null);
  assert.match(tenantMarkdown(r.tenants[0], r.window), /No GPU allocations in this window/);
});

test('tenants file: a --tokens file reads as is ("*" skipped), and bad entries are refused', () => {
  const tok = [{ name: 'admin', sha256: 'x', roles: ['admin'], tenant: '*' }, { name: 'acme', sha256: 'y', roles: ['read'], tenant: { namespaces: ['acme'] } }].map(x => JSON.stringify(x)).join('\n');
  assert.deepEqual(parseTenants(tok).map(t => [t.name, t.scope]), [['acme', { namespaces: ['acme'] }]]);
  const ex = parseTenants(fs.readFileSync(path.join(here, '..', '..', 'docs', 'examples', 'tenant-report', 'tenants.json'), 'utf8'));
  assert.deepEqual(ex.map(t => [t.name, t.sla.credits.length]), [['acme', 3], ['globex', 2]], 'the documented example parses');
  assert.throws(() => parseTenants('[{"name":"a","scope":{}}]'), /needs a name and a scope/);
  assert.throws(() => parseTenants('[{"name":"a","scope":{"pools":["p"]},"sla":{"target":150}}]'), /percentage/);
  assert.throws(() => parseTenants('[{"name":"a","scope":{"pools":["p"]},"sla":{"target":99,"credits":[{"below":99}]}}]'), /each credit/);
  assert.throws(() => parseTenants('[{"name":"a","scope":{"pools":["p"]}},{"name":"a","scope":{"pools":["q"]}}]'), /twice/);
  assert.throws(() => parseTenants('[{"name":"a","scope":{"pools":["p"]},"pricePerGpuHour":-1}]'), /not a price/);
});

function phillyWeek() {
  const jobs = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(here, 'fixtures', 'real', 'philly-job-log-2017-11-07-15.json.gz'))).toString());
  const from = Date.UTC(2017, 10, 8, 8) / 1000, to = from + 7 * 86400; // 8–15 Nov, Pacific
  const x = Philly.jobLog(jobs, { from, to }), s = new MemStore();
  s.append('placement', x.placements); s.append('job', x.outcomes);
  return { s, from, to };
}

test('real data (Philly, one week): one report per virtual cluster, matching the golden file; the parts add up to the fleet', () => {
  const { s, from, to } = phillyWeek();
  const tenants = tenantsByNamespace(s, { from, to });
  assert.equal(tenants.length, 11);
  const r = tenantReport(s, { from, to, tenants });
  const md = r.tenants.map(t => tenantMarkdown(t, r.window)).join('\n---\n\n');
  if (process.env.UPDATE_GOLDEN) { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, md); }
  assert.equal(md, fs.readFileSync(GOLDEN, 'utf8'), 'regenerate with UPDATE_GOLDEN=1 node --test tests/tenant-report.test.mjs and review the diff');
  const total = r.tenants.reduce((x, t) => x + t.gpuHours.allocated, 0);
  assert.ok(Math.abs(total - 315422) < 2, `${total} GPU-hours across tenants; goodput counts 315,422 for the fleet`);
  for (const t of r.tenants) {
    // Philly records no failure cause: nothing is the provider's for sure, the floor counts every failure
    assert.equal(t.availability, 1); assert.equal(t.gpuHours.lost.provider, 0);
    assert.ok(t.availabilityIfUnknownIsProvider <= 1 && t.availabilityIfUnknownIsProvider >= t.goodput - 1e-3, t.name);
  }
  const big = r.tenants.find(t => t.name === '6214e9');
  assert.equal(Math.round(big.gpuHours.allocated), 70403); assert.equal(Math.round(big.gpuHours.lost.unknown), 18029);
});

test('real data (Philly): detected fleet incidents land on the tenants whose attempts failed in them, by cause category only', () => {
  const { s, from, to } = phillyWeek();
  s.append('incident', Detect.groupIncidents(Detect.detectJobFailures(s, { from, to, binS: 600, minFailures: 20 }), { gapS: 1800 }).map(i => RCA.diagnose(s, i, {})));
  const r = tenantReport(s, { from, to, tenants: tenantsByNamespace(s, { from, to }) });
  const big = r.tenants.find(t => t.name === '6214e9');
  assert.ok(big.incidents.length >= 5 && big.incidents.some(i => i.cause === 'workload'), JSON.stringify(big.incidents.map(i => i.cause)));
  for (const t of r.tenants) {
    const md = tenantMarkdown(t, r.window);
    for (const o of r.tenants) if (o.name !== t.name) assert.ok(!md.includes(o.name), `${t.name}'s page names ${o.name}`);
  }
});

test('CLI: --month, --tenants, --out writes one page per tenant, --json; errors are plain', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-')), store = path.join(dir, 'store'), tf = path.join(dir, 'tenants.json');
  const ds = await openStore(store), recs = fleet();
  for (const k of ['placement', 'job']) ds.append(k, recs.query(k));
  if (ds.flush) ds.flush();
  fs.writeFileSync(tf, TENANTS);
  const run = (...a) => spawnSync(process.execPath, [cli, ...a, '--store', store], { encoding: 'utf8' });
  const j = run('tenant-report', '--month', '2026-11', '--tenants', tf, '--out', path.join(dir, 'out'), '--json');
  assert.equal(j.status, 0, j.stderr);
  const o = JSON.parse(j.stdout);
  assert.deepEqual(o.tenantReport.window, { from: T0, to: Date.UTC(2026, 11, 1) / 1000 });
  assert.equal(o.tenantReport.tenants[0].sla.credit, 360);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'out')).sort(), ['acme.md', 'globex.md']);
  const auto = run('tenant-report', '--from', '2026-11-01', '--to', '2026-11-02', '--tenant', 'globex');
  assert.equal(auto.status, 0, auto.stderr); assert.match(auto.stdout, /^# globex: GPU service report/);
  assert.match(run('tenant-report', '--month', '2026-13').stderr, /--month takes YYYY-MM/);
  assert.match(run('tenant-report', '--tenant', 'nobody').stderr, /no tenant nobody/);
});
