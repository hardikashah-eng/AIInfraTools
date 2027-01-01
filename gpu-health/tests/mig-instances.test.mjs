import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { samplesFromExporter, readSamples, MIG_LABELS } from '../src/ingest.mjs';
import { migSummary } from '../src/mig.mjs';
import { analyze } from '../src/analyze.mjs';
import { loadConfig } from '../src/config.mjs';
import { markdown, html } from '../src/report.mjs';

const MIG = fs.readFileSync(new URL('./fixtures/mig/a100-mig.prom', import.meta.url), 'utf8');
const cfg = loadConfig({});

test('a MIG GPU is one device: its own readings on the GPU, each instance apart', () => {
  const s = samplesFromExporter(MIG, { t: 1000 });
  assert.equal(s.length, 1);
  const g = s[0];
  assert.equal(g.node, 'mig-node-1'); assert.equal(g.gpu, '0'); assert.equal(g.sku, 'A100-SXM4-40GB');
  assert.equal(g.tempC, 41); assert.equal(g.powerW, 92.5); assert.equal(g.memUsedGB, 20);
  // no instance's activity or pod becomes the GPU's (before: the last instance read won)
  assert.equal(g.tensor, undefined); assert.equal(g.sm, undefined); assert.equal(g.dram, undefined); assert.equal(g.job, undefined);
  assert.deepEqual(g.mig.map(i => i.id), ['2', '5', '13'], 'sorted by number, not text');
  const [i2, i5, i13] = g.mig;
  assert.deepEqual(i2, { id: '2', profile: '3g.20gb', job: 'chat-5f2', sm: 0.77, tensor: 0.42, dram: 0.55 });
  assert.deepEqual(i5, { id: '5', profile: '2g.10gb', tensor: 0 });
  assert.equal(i13.job, 'embed-7d9'); assert.equal(i13.tensor, 0.01); assert.equal(i13.profile, '1g.5gb');
  assert.deepEqual(g.faults, []);
});

test('an XID on an instance is the GPU\'s fault, listed once, and stays on the instance it came from', () => {
  const txt = MIG.replace(/(DCGM_FI_DEV_XID_ERRORS\{[^}]*GPU_I_ID="13"[^}]*\}) 0/, '$1 43').replace(/(DCGM_FI_DEV_XID_ERRORS\{[^}]*GPU_I_ID="2"[^}]*\}) 0/, '$1 43');
  const [g] = samplesFromExporter(txt, { t: 1 });
  assert.deepEqual(g.faults, ['xid43']);
  assert.deepEqual(g.mig.find(i => i.id === '13').faults, ['xid43']);
  assert.deepEqual(g.mig.find(i => i.id === '2').faults, ['xid43']);
  assert.equal(g.mig.find(i => i.id === '5').faults, undefined);
});

test('a DCGM blank on an instance is no reading; the instance stays', () => {
  const txt = MIG.replace(/(DCGM_FI_PROF_PIPE_TENSOR_ACTIVE\{[^}]*GPU_I_ID="5"[^}]*\}) 0\.000000/, '$1 9223372036854775794');
  const [g] = samplesFromExporter(txt, { t: 1 });
  assert.deepEqual(g.mig.find(i => i.id === '5'), { id: '5', profile: '2g.10gb' });
});

test('compute-instance series (GPU_CI_ID, dcgm-exporter 4.8.4) go under their GPU instance and do not overwrite it', () => {
  const txt = [
    'DCGM_FI_PROF_SM_ACTIVE{gpu="1",Hostname="n",GPU_I_PROFILE="4g.40gb",GPU_I_ID="1",pod="p"} 0.5',
    'DCGM_FI_PROF_SM_ACTIVE{gpu="1",Hostname="n",GPU_I_PROFILE="4g.40gb",GPU_I_ID="1",GPU_CI_ID="0"} 0.9',
    'DCGM_FI_PROF_SM_ACTIVE{gpu="1",Hostname="n",GPU_I_PROFILE="4g.40gb",GPU_I_ID="1",GPU_CI_ID="1"} 0.1',
  ].join('\n');
  const [g] = samplesFromExporter(txt, { t: 1 });
  assert.equal(g.mig[0].sm, 0.5);
  assert.equal(g.mig[0].job, 'p');
  assert.deepEqual(g.mig[0].computeInstances, [{ id: '0', sm: 0.9 }, { id: '1', sm: 0.1 }]);
});

test('GPUs without MIG read as before, and a mapping can turn MIG reading off or rename its labels', () => {
  const plain = 'DCGM_FI_PROF_PIPE_TENSOR_ACTIVE{gpu="0",Hostname="n",pod="a"} 0.3\nDCGM_FI_DEV_GPU_TEMP{gpu="0",Hostname="n"} 50';
  const [p] = samplesFromExporter(plain, { t: 1 });
  assert.equal(p.tensor, 0.3); assert.equal(p.job, 'a'); assert.equal(p.mig, undefined);
  // mig: null: the old per-GPU reading (the last instance wins), for a collector that already splits instances
  const [off] = samplesFromExporter(MIG, { t: 1, mappings: { nvidia: { mig: null } } });
  assert.equal(off.mig, undefined); assert.equal(typeof off.tensor, 'number');
  const renamed = 'DCGM_FI_PROF_SM_ACTIVE{gpu="0",Hostname="n",inst="7",prof="1g.10gb"} 0.2';
  const [r] = samplesFromExporter(renamed, { t: 1, mappings: { nvidia: { mig: { instance: 'inst', profile: 'prof' } } } });
  assert.deepEqual(r.mig, [{ id: '7', profile: '1g.10gb', sm: 0.2 }]);
  assert.deepEqual(MIG_LABELS, { instance: 'GPU_I_ID', profile: 'GPU_I_PROFILE', computeInstance: 'GPU_CI_ID' });
  // other vendors are not read for MIG labels
  const amd = 'gpu_gfx_activity{gpu_id="0",hostname="m",GPU_I_ID="3"} 50';
  const [a] = samplesFromExporter(amd, { t: 1 });
  assert.equal(a.mig, undefined); assert.equal(a.sm, 0.5);
});

test('instances survive a JSONL round trip', () => {
  const [g] = samplesFromExporter(MIG, { t: 5 });
  const [back] = readSamples(JSON.stringify(g));
  assert.deepEqual(back.mig, g.mig);
});

// a window of scrapes every 60 s: instance 13 held and idle, 2 busy, 5 never held
const scrapes = (from, n, txt = MIG) => Array.from({ length: n }, (_, k) => samplesFromExporter(txt, { t: from + 60 * k })[0]);

test('idle, unused and busy instances', () => {
  const r = migSummary(scrapes(0, 20), cfg);
  assert.equal(r.gpus, 1);
  assert.deepEqual(r.instances.map(i => i.key), ['mig-node-1/0/2', 'mig-node-1/0/5', 'mig-node-1/0/13']);
  assert.deepEqual(r.counts, { instances: 3, held: 2, idle: 1, unused: 1 });
  const idle = r.findings.find(f => f.rule === 'idle-instance');
  assert.equal(idle.key, 'mig-node-1/0/13'); assert.deepEqual(idle.jobs, ['embed-7d9']); assert.equal(idle.profile, '1g.5gb');
  assert.match(idle.message, /tensor 1\.0%, HBM bandwidth 2\.0% on average over 19 min/);
  const unused = r.findings.find(f => f.rule === 'unused-instance');
  assert.equal(unused.key, 'mig-node-1/0/5'); assert.equal(unused.severity, 'info');
  const busy = r.instances.find(i => i.id === '2');
  assert.ok(Math.abs(busy.tensorMean - 0.42) < 1e-9); assert.deepEqual(busy.jobs, ['chat-5f2']);
  assert.ok(!r.findings.some(f => f.key === 'mig-node-1/0/2'));
});

test('an idle instance held for less than idleAlertMin is not flagged; the threshold comes from the config', () => {
  assert.ok(!migSummary(scrapes(0, 5), cfg).findings.some(f => f.rule === 'idle-instance'), '4 min < 10 min');
  assert.ok(migSummary(scrapes(0, 5), loadConfig({ efficiency: { idleAlertMin: 3 } })).findings.some(f => f.rule === 'idle-instance'));
  // a higher idle bar makes the 42 % tensor instance idle too
  const r = migSummary(scrapes(0, 20), loadConfig({ efficiency: { idleTensor: 0.5, idleDram: 0.6 } }));
  assert.equal(r.counts.idle, 2);
});

test('a layout change and instance series that stop are reported with when', () => {
  const before = scrapes(0, 3);
  const relaid = MIG.replace(/GPU_I_PROFILE="2g\.10gb",GPU_I_ID="5"/g, 'GPU_I_PROFILE="1g.5gb",GPU_I_ID="9"');
  const after = scrapes(180, 3, relaid);
  const gone = scrapes(360, 2, MIG.split('\n').filter(l => !/GPU_I_ID/.test(l)).join('\n'));
  const r = migSummary([...before, ...after, ...gone], cfg);
  const lc = r.findings.filter(f => f.rule === 'layout-changed');
  assert.equal(lc.length, 1);
  assert.equal(lc[0].t, 180);
  assert.match(lc[0].message, /2:3g\.20gb,5:2g\.10gb,13:1g\.5gb → 2:3g\.20gb,9:1g\.5gb,13:1g\.5gb/);
  assert.match(lc[0].fix, /4\.8\.4/);
  const nd = r.findings.find(f => f.rule === 'no-instance-data');
  assert.equal(nd.t, 360); assert.match(nd.message, /2 later samples carry none/);
  assert.ok(r.instances.some(i => i.id === '9') && r.instances.some(i => i.id === '5'));
});

test('the window bounds what is read', () => {
  const all = scrapes(0, 20);
  assert.equal(migSummary(all, cfg, { from: 10_000, to: 20_000 }).gpus, 0);
  assert.equal(migSummary(all, cfg, { from: 0, to: 120 }).instances[0].samples, 3);
});

test('analyze adds a mig section only when the samples carry instances, and the reports show it', () => {
  const now = 19 * 60;
  const a = analyze({ samples: scrapes(0, 20), cfg, now, windowDays: 1 });
  assert.equal(a.mig.counts.idle, 1);
  const md = markdown(a, []);
  assert.match(md, /## MIG instances/);
  assert.match(md, /\| mig-node-1\/0\/13 \| 1g\.5gb \| embed-7d9 \| 1% \| 1% \| 2% \|/);
  assert.match(md, /\*\*idle-instance\*\*/);
  assert.match(html(a, []), /<h2>MIG instances<\/h2>/);
  const plain = samplesFromExporter('DCGM_FI_PROF_PIPE_TENSOR_ACTIVE{gpu="0",Hostname="n"} 0.3', { t: now });
  const b = analyze({ samples: plain, cfg, now, windowDays: 1 });
  assert.equal('mig' in b, false);
  assert.doesNotMatch(markdown(b, []), /MIG instances/);
});

test('gpu-health analyze --prom prints the MIG line and --json carries the mig section', async () => {
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-mig-'));
  const cli = new URL('../tools/gpu-health.mjs', import.meta.url).pathname, prom = new URL('./fixtures/mig/a100-mig.prom', import.meta.url).pathname;
  const txt = spawnSync(process.execPath, [cli, 'analyze', '--prom', prom, '--state', path.join(dir, 'a')], { encoding: 'utf8' });
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, /MIG: 3 GPU instances on 1 GPU · 2 held a pod · 0 idle · 1 unused/);
  const j = spawnSync(process.execPath, [cli, 'analyze', '--prom', prom, '--state', path.join(dir, 'b'), '--json'], { encoding: 'utf8' });
  assert.equal(j.status, 0, j.stderr);
  assert.deepEqual(JSON.parse(j.stdout).mig.counts, { instances: 3, held: 2, idle: 0, unused: 1 });
  fs.rmSync(dir, { recursive: true, force: true });
});
