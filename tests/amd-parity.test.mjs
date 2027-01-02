// AMD parity audit (AIT-22): the neocloud features run on AMD Instinct MI300X and MI355X fixtures and give what they
// give on NVIDIA, and no neocloud source has an NVIDIA-only path that docs/AMD-PARITY.md doesn't list. The table in
// that doc is checked here: a row that claims parity names a test that exists.
// Fixtures: gpu-health/tests/fixtures/amd (device-metrics-exporter's documented shape, not captured from hardware;
// see its README) and fleetops/tests/fixtures/dcgm.prom.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seriesToDevices, otlpMetricsToSeries, VENDOR_METRICS } from '../fleetops/src/ingest.mjs';
import { pullPrometheus, DEVICE_QUERY } from '../fleetops/src/pull.mjs';
import { MemStore } from '../fleetops/src/memstore.mjs';
import { diagnose } from '../fleetops/src/rca.mjs';
import * as Bench from '../fleetops/src/bench.mjs';
import { tdpOf } from '../fleetops/src/power.mjs';
import { samplesFromExporter } from '../gpu-health/src/ingest.mjs';
import { assessHealth } from '../gpu-health/src/health.mjs';
import { loadConfig } from '../gpu-health/src/config.mjs';
import { VENDORS } from '../gpu-health/src/vendors.mjs';
import { gpuKey, GPU_SPECS } from '../gpu-ledger/src/core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const AMD = 'gpu-health/tests/fixtures/amd/', FIXTURES = ['mi300x-spx.prom', 'mi300x-cpx.prom', 'mi300x-dpx-shared-id.prom', 'mi355x-spx.prom'].map(f => AMD + f).concat('fleetops/tests/fixtures/dcgm.prom');
const DOC = 'docs/AMD-PARITY.md';

// exporter text → the series shape remote_write and query_range give: one series per line, labels and one sample
const toSeries = (text, t = 1000) => text.split('\n').filter(l => l && !l.startsWith('#')).map(l => {
  const m = l.match(/^([A-Za-z_:][\w:]*)(?:\{(.*)\})?\s+(\S+)/), labels = { __name__: m[1] };
  for (const kv of (m[2] || '').matchAll(/(\w+)="([^"]*)"/g)) labels[kv[1]] = kv[2];
  return { labels, samples: [{ t, v: +m[3] }] };
});
const fields = d => Object.keys(d).filter(k => d[k] != null && k !== 'source').sort();
const byGpu = list => Object.fromEntries(list.map(d => [d.gpu, d]));

test('remote_write: MI300X (SPX, CPX, DPX) and MI355X devices keep every field a direct scrape gives, as DCGM does', () => {
  for (const f of FIXTURES) {
    const text = read(f), direct = byGpu(samplesFromExporter(text, { t: 1000 })), { devices } = seriesToDevices(toSeries(text));
    assert.equal(devices.length, Object.keys(direct).length, f);
    for (const d of devices) {
      assert.deepEqual(fields(d), fields(direct[d.gpu]), `${f} GPU ${d.gpu}: remote_write must not drop fields`);
      for (const k of ['powerW', 'throttle', 'eccDbeTotal', 'eccSbeTotal', 'memTotalGB', 'clockMHz']) assert.equal(d[k], direct[d.gpu][k], `${f} GPU ${d.gpu} ${k}`);
    }
  }
  // the one series left unmapped on purpose: package-power (PPT) residency is a power cap, not a thermal limit
  const { unmapped } = seriesToDevices(toSeries(read(AMD + 'mi300x-spx.prom')));
  assert.equal(unmapped, 8, 'only gpu_violation_ppt_residency_percentage, one per GPU');
});

test('OTLP metrics: an MI355X sent through an OpenTelemetry Collector keeps power, throttle and ECC', () => {
  const series = toSeries(read(AMD + 'mi355x-spx.prom'));
  const body = { resourceMetrics: [{ resource: { attributes: [] }, scopeMetrics: [{ metrics: series.map(s => ({ name: s.labels.__name__,
    gauge: { dataPoints: [{ asDouble: s.samples[0].v, timeUnixNano: '1000000000000', attributes: Object.entries(s.labels).filter(([k]) => k !== '__name__').map(([key, v]) => ({ key, value: { stringValue: v } })) }] } })) }] }] };
  const g1 = byGpu(seriesToDevices(otlpMetricsToSeries(body)).devices)['1'];
  assert.deepEqual([g1.vendor, g1.memTotalGB, g1.eccSbeTotal, g1.eccDbeTotal], ['amd', 288, 4, 1]);
  assert.ok(Number.isFinite(g1.powerW) && Number.isFinite(g1.throttle), JSON.stringify(g1));
});

test('routing: every metric a vendor profile maps names one vendor, and the Prometheus pull asks for all of them', () => {
  const owners = new Map();
  for (const [v, p] of Object.entries(VENDORS)) for (const n of [...Object.keys((p.mapping || {}).fields || {}), (p.mapping || {}).fault].filter(Boolean).map(n => n.replace(/\{.*$/, ''))) {
    assert.ok(!owners.has(n) || owners.get(n) === v, `${n} is mapped by both ${owners.get(n)} and ${v}`);
    owners.set(n, v);
  }
  assert.deepEqual([...VENDOR_METRICS.entries()].sort(), [...owners.entries()].sort());
  const re = new RegExp(`^(?:${DEVICE_QUERY.match(/__name__=~"([^"]+)"/)[1]})$`);
  for (const n of owners.keys()) assert.ok(re.test(n), `the pull query misses ${n}`);
  for (const n of ['gpu_package_power', 'gpu_violation_socket_thermal_residency_percentage', 'gpu_ecc_correct_total', 'gpu_total_vram', 'sambanova_tile_exec_percent', 'habanalabs_utilization', 'neuroncore_utilization_ratio'])
    assert.ok(re.test(n), n);
  assert.ok(!re.test('gpu_violation_ppt_residency_percentage'), 'PPT residency stays out');
});

test('Prometheus pull: an MI355X with a new uncorrectable ECC error is quarantined from pulled history, like a scrape', async () => {
  const now = 100000, faultyText = read(AMD + 'mi355x-spx.prom');
  const cleanText = faultyText.replace(/gpu_ecc_(un)?correct_total\{([^}]*)\} \d+/g, 'gpu_ecc_$1correct_total{$2} 0');
  const clean = toSeries(cleanText), faulty = toSeries(faultyText), ts = Array.from({ length: 24 }, (_, i) => now - (23 - i) * 600);
  // what Prometheus would answer: the series the query names, 20 clean samples then 4 with the error
  const series = clean.map((s, j) => ({ labels: s.labels, samples: ts.map((t, i) => ({ t, v: (i < 20 ? s : faulty[j]).samples[0].v })) }));
  const fetcher = async url => {
    const q = decodeURIComponent(new URL(url).searchParams.get('query')), re = new RegExp(`^(?:${q.match(/__name__=~"([^"]+)"/)[1]})$`);
    return { status: 'success', data: { result: series.filter(s => re.test(s.labels.__name__)).map(s => ({ metric: s.labels, values: s.samples.map(x => [x.t, String(x.v)]) })) } };
  };
  const store = new MemStore();
  const got = await pullPrometheus(store, 'http://prometheus.monitoring.svc:9090', { from: ts[0], to: now, fetcher, serving: false, nccl: false });
  assert.equal(got.device, 24 * 8); assert.equal(got.unmapped, 0, 'the query asks only for mapped metrics (PPT residency is never pulled)');
  const samples = store.query('device', {});
  assert.ok(samples.every(s => Number.isFinite(s.powerW) && Number.isFinite(s.throttle)), 'socket power and throttle on every pulled sample');
  const h = assessHealth({ samples, cfg: loadConfig(), now });
  assert.equal(h.gpus['mi355x-01/1'].state, 'quarantined');
  for (const g of ['0', '2', '3', '4', '5', '6', '7']) assert.equal(h.gpus[`mi355x-01/${g}`].state, 'serving', g);
});

test('rca: a straggling MI300X is checked with amd-smi and the ROCm Validation Suite, an H100 still with nvidia-smi', () => {
  const base = Bench.generate({ perCause: 1, seed: 4, only: ['straggler'] })[0];
  const verify = vendor => {
    const s = new MemStore();
    for (const k of Object.keys(base.store.data)) s.append(k, base.store.query(k).filter(r => k !== 'device' || r.node !== base.component));
    s.append('device', ['0', '1', '2', '3'].map(gpu => ({ t: base.incident.from + 300, node: base.component, gpu, vendor, kind: 'gpu', clockMHz: 900, maxClockMHz: 2100, tempC: 95, faults: [] })));
    const top = diagnose(s, base.incident).hypotheses[0];
    assert.equal(top.rule, 'straggler');
    return top.verify[0];
  };
  const amd = verify('amd'), nv = verify('nvidia');
  assert.match(amd, /amd-smi metric/); assert.match(amd, /rvs/); assert.doesNotMatch(amd, /nvidia-smi/);
  assert.match(nv, /nvidia-smi -q -d PERFORMANCE/);
});

test('power and chargeback: MI300X and MI355X telemetry names resolve to their registry chips', () => {
  assert.equal(tdpOf('AMD Instinct MI300X OAM'), 750); assert.equal(tdpOf('AMD Instinct MI355X OAM'), 1400);
  assert.equal(gpuKey('AMD Instinct MI300X OAM'), 'MI300X'); assert.equal(gpuKey('AMD Instinct MI355X OAM'), 'MI355X');
  assert.deepEqual([GPU_SPECS.MI300X.hbmGB, GPU_SPECS.MI355X.hbmGB], [192, 288]);
});

// Sources in the neocloud tools that name an NVIDIA tool, metric or label and nothing on AMD. Each is NVIDIA-only by
// design or a listed gap, and docs/AMD-PARITY.md names it. A new file here fails the test until it gets an AMD path
// or a line in the doc.
const NVIDIA_ONLY = {
  'fleetops/src/adapters/nvsentinel.mjs': 'NVSentinel is NVIDIA\'s own fault pipeline',
  'fleetops/src/nvsentinel-coverage.mjs': 'NVSentinel is NVIDIA\'s own fault pipeline',
  'fleetops/src/adapters/philly.mjs': 'a public trace recorded on an NVIDIA cluster',
  'gpu-health/src/fabric.mjs': 'NVLink fabric (GB200/GB300 NVL72); XGMI link errors come through the AMD profile',
  'fleetops/src/query/saved.mjs': 'description text only; the query counts AMD RAS lines',
  'fleetops/src/dra-health.mjs': 'gap: the NVIDIA DRA driver\'s taints only',
  'fleetops/src/inject.mjs': 'gap: fault injection with dcgmi and nvidia-smi only',
  'gpu-health/src/collectors.mjs': 'gap: checks dcgm-exporter\'s collector list only',
  'gpu-health/src/dcgm-canonical.mjs': 'DCGM\'s own field names (4.6/4.7 canonical aliases); AMD exporter renames are in metric-renames.mjs',
  'gpu-health/src/dcgm-migrate.mjs': 'rewrites DCGM\'s own field names to their 4.6/4.7 canonical aliases; AMD exporter renames are in metric-renames.mjs',
};
const NV = /DCGM_FI_|dcgmi|nvidia-smi|NVLink|(?<!docs\.)nvidia\.com\//, AMDISH = /amd|rocm|xgmi|\brvs\b/i;
const sources = dir => fs.readdirSync(path.join(ROOT, dir), { recursive: true }).filter(f => f.endsWith('.mjs')).map(f => path.join(dir, f).split(path.sep).join('/'));

test('no silent NVIDIA-only path: a neocloud source that names NVIDIA tooling has an AMD path or a line in the parity doc', () => {
  const doc = read(DOC), found = [];
  for (const f of ['fleetops/src', 'gpu-health/src', 'gpu-ledger/src'].flatMap(sources)) {
    const text = read(f);
    if (NV.test(text) && !AMDISH.test(text)) found.push(f);
  }
  for (const f of found) assert.ok(NVIDIA_ONLY[f], `${f} names NVIDIA tooling with no AMD path: add one, or list it in ${DOC} and here`);
  for (const f of Object.keys(NVIDIA_ONLY)) {
    assert.ok(found.includes(f), `${f} has an AMD path now (or is gone): take it off the list and update ${DOC}`);
    assert.ok(doc.includes('`' + f + '`'), `${DOC} names ${f}`);
  }
});

test('the parity table: every row says where it stands; parity rows name a test that exists, gaps name a follow-up', () => {
  const rows = read(DOC).split('\n').filter(l => /^\| [^-|]/.test(l) && !/^\| Feature /.test(l)).map(l => l.split('|').slice(1, -1).map(c => c.trim()));
  assert.ok(rows.length >= 15, `${rows.length} rows`);
  const STATUS = /^(parity|fixed here|same code, no fixture|gap|n\/a|open PR #\d+)$/;
  for (const [feature, , mi300, mi355, evidence] of rows) {
    for (const s of [mi300, mi355]) assert.match(s, STATUS, `${feature}: "${s}"`);
    const tested = [mi300, mi355].some(s => /^(parity|fixed here)$/.test(s));
    if (tested) {
      const cites = [...evidence.matchAll(/`([^`]+\.test\.mjs)`: "([^"]+)"/g)];
      assert.ok(cites.length, `${feature}: name the test as \`file\`: "title"`);
      for (const [, file, title] of cites) assert.ok(read(file).includes(title), `${feature}: no test "${title}" in ${file}`);
    }
    if ([mi300, mi355].some(s => /^(gap|open PR)/.test(s))) assert.match(evidence, /Follow-up|PR #\d+/, `${feature}: a gap names its follow-up`);
  }
});
