// Alibaba GenTD26 import, gateway incident detection (latency and errors) and the RCA rules that read gateway records.
// The fixtures are synthetic rows with GenTD26's columns: the dataset's repository states no license for reuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import * as Pub from '../src/adapters/public.mjs';
import * as Detect from '../src/detect.mjs';
import * as RCA from '../src/rca.mjs';
import { severityOf } from '../src/incidents.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const T0 = 1662858720; // GenTD26's first container sample (anonymized, shifted)

// three containers over 30 minutes, the files the importer reads
function files({ minutes = 30 } = {}) {
  const c = ['aaa', 'bbb', 'ccc'], f = {};
  const rows = (fn, head = 'timestamp_anon,value,container_ip') => [head, ...Array.from({ length: minutes }, (_, m) => c.map((id, i) => fn(T0 + m * 60 + 5 + i, id, m, i))).flat().filter(Boolean)].join('\n') + '\n';
  f['qps.csv'] = ['timestamp_anon,value,container_ip,request_type', ...Array.from({ length: minutes }, (_, m) => [...c.map(id => `${T0 + m * 60 + 1}.0,0.5,${id},Generative Requests`), `${T0 + m * 60 + 2}.0,0.09,,API Requests`]).flat()].join('\n') + '\n';
  f['pipeline_inference_data_anon.csv'] = rows((t, id, m, i) => `${t}.0,${15000 + 1000 * i},${id}`);
  f['model_predict_data_anon.csv'] = rows((t, id, m, i) => (i === 0 ? `${t}.0,12000,${id}` : null));
  f['queue_rt_raw_anon.csv'] = 'value,container_ip,timestamp_anon\n' + Array.from({ length: minutes }, (_, m) => `200.0,aaa,${T0 + m * 60 + 7}.0`).join('\n') + '\n';
  f['queue_size_raw_anon.csv'] = 'value,container_ip,timestamp_anon\n' + Array.from({ length: minutes }, (_, m) => `${m % 3}.0,,${T0 + m * 60}.0`).join('\n') + '\n';
  f['pipeline_update_latency_anon.csv'] = rows((t, id, m, i) => (i < 2 ? `${t}.0,${8000 + 100 * i},${id}` : null));
  f['basemodel_update_latency_anon.csv'] = rows((t, id, m, i) => (i === 0 && m % 5 === 0 ? `${t}.0,22000,${id}` : null));
  f['lora_update_latency_anon.csv'] = rows((t, id, m, i) => (i === 1 ? `${t}.0,4000,${id}` : null));
  f['controlnet_latency_data_anon.csv'] = rows((t, id, m, i) => (i === 2 && m % 2 ? `${t}.0,3800,${id}` : null));
  f['pod_gpu_duty_cycle_anon.csv'] = 'value,timestamp_anon,container_ip\n' + Array.from({ length: minutes }, (_, m) => c.map((id, i) => `${20 + 30 * i}.0,${T0 + m * 60}.0,${id}`)).flat().join('\n') + '\n';
  f['pod_gpu_memory_used_bytes_anon.csv'] = rows((t, id) => `${t}.0,33879490560.0,${id}`);
  f['lora_request_trace.csv'] = ['gmt_create,predict_type,predict_status,exec_time_seconds,groupId,prompt_length,negative_prompt_length,num_images_per_prompt,num_inference_steps,checkpoint_model_version_id,num_lora',
    '2024-11-15 16:57:50,TXT_2_IMG,SUCCEED,32.0,G0000,63.0,26.0,1.0,30.0,M0000,0',
    '2024-11-15 16:58:10,TXT_2_IMG,FAILED,0.0,G0001,63.0,,1.0,30.0,M0000,0',
    '2024-11-15 17:10:00,TXT_2_IMG,SUCCEED,40.0,G0002,93.0,,1.0,40.0,M0001,1',
    '2024-11-15 17:20:00,TXT_2_IMG,PENDING,,G0003,93.0,,1.0,40.0,M0001,1',
    'not-a-time,TXT_2_IMG,SUCCEED,1.0,G0004,1,,1,1,M0001,0'].join('\n') + '\n';
  return f;
}
const reader = f => n => (Object.hasOwn(f, n) ? f[n] : null);

test('gentd26: gateway windows per minute, the API rate apart, pod GPUs, and the app trace per hour', () => {
  const x = Pub.gentd26(reader(files()));
  assert.deepEqual(x.missing, []);
  assert.deepEqual(x.statuses, { SUCCEED: 3, FAILED: 1, PENDING: 1 });
  const pipe = x.gateway.filter(r => r.model === 'sd-pipeline'), api = x.gateway.filter(r => r.model === 'api');
  assert.equal(pipe.length, 30);
  assert.equal(api.length, 30);
  const w = pipe[5];
  assert.equal(w.gateway, 'gentd26'); assert.equal(w.windowS, 60); assert.equal(w.t % 60, 0);
  assert.equal(w.rate, 1.5, 'the containers\' QPS summed');
  assert.equal(api[5].rate, 0.09);
  assert.equal(w.latencyP50, 16, 'e2e in seconds'); assert.ok(w.latencyP99 > 16.9 && w.latencyP99 <= 17);
  assert.equal(w.requestsTimed, 3); assert.equal(w.predictP50, 12); assert.equal(w.queueWaitP50, 0.2);
  assert.equal(w.pipelineUpdateP50, 8.05); assert.equal(w.loraLoads, 1); assert.equal(w.loraLoadP50, 4);
  assert.equal(pipe[0].baseModelLoads, 1); assert.equal(pipe[1].baseModelLoads, undefined, 'no load in the minute: absent, not 0');
  assert.equal(pipe.filter(r => r.controlnetLoads).length, 15);
  assert.ok(pipe.every(r => r.queued >= 0));
  // devices: one per pod and minute, duty cycle as a 0–1 share, memory in GB
  assert.equal(x.device.length, 90);
  const d = x.device.find(r => r.node === 'ccc');
  assert.equal(d.sm, 0.8); assert.equal(d.utilSource, 'gpu-duty-cycle'); assert.equal(d.memUsedGB, 33.8795); assert.equal(d.gpu, '0');
  // the app trace: an hour per checkpoint, and all checkpoints together; PENDING is unfinished, not a failure
  const app = x.gateway.filter(r => r.gateway === 'gentd26-app');
  const all = app.filter(r => r.model === 'all');
  assert.deepEqual(all.map(r => [r.windowS, r.requests, r.failed, r.unfinished, r.failRate, r.latencyP50]), [[3600, 2, 1, undefined, 0.5, 32], [3600, 2, 0, 1, 0, 40]]);
  assert.equal(app.find(r => r.model === 'M0000').failRate, 0.5);
  assert.equal(Pub.gentd26(reader(files()), { appWindowS: 600 }).gateway.filter(r => r.gateway === 'gentd26-app' && r.model === 'all').length, 3);
});

test('gentd26: missing files are reported and the rest imported; none at all gives nothing', () => {
  const f = files(); delete f['qps.csv']; delete f['lora_request_trace.csv'];
  const x = Pub.gentd26(reader(f));
  assert.deepEqual(x.missing, ['qps.csv', 'lora_request_trace.csv']);
  assert.ok(x.gateway.length && x.gateway.every(r => r.rate === undefined && r.gateway === 'gentd26'));
  const none = Pub.gentd26(() => null);
  assert.equal(none.missing.length, Pub.GENTD26_FILES.length);
  assert.deepEqual([none.gateway.length, none.device.length], [0, 0]);
});

// gateway windows for one model: a steady day, then `bad` windows from `at`
function gatewayDay(s, { gateway = 'gw', model = 'm', n = 288, windowS = 300, lat = i => 2 + 0.1 * (i % 5), reqs = () => 100, fail = () => 0.01 } = {}) {
  s.append('gateway', Array.from({ length: n }, (_, i) => {
    const r = reqs(i);
    return { t: 1_700_000_000 + (i + 1) * windowS, gateway, model, windowS, requests: r, rate: r / windowS, latencyP50: lat(i) / 2, latencyP99: lat(i), failRate: fail(i) };
  }));
}

test('detectGateway: a latency regression and a failure burst, each on its own gateway model', () => {
  const s = new MemStore();
  gatewayDay(s, { lat: i => (i >= 250 && i < 262 ? 9 : 2 + 0.1 * (i % 5)), fail: i => (i >= 200 && i < 204 ? 0.2 : 0.01) });
  gatewayDay(s, { model: 'quiet' });
  const inc = Detect.detectGateway(s, {});
  const lat = inc.filter(i => i.symptom === 'latency'), err = inc.filter(i => i.symptom === 'errors');
  assert.equal(lat.length, 1); assert.equal(err.length, 1);
  assert.equal(lat[0].pool, 'gw/m'); assert.equal(lat[0].metric, 'latencyP99'); assert.equal(lat[0].peak, 9);
  assert.ok(lat[0].from <= 1_700_000_000 + 251 * 300 && lat[0].alarmAt <= 1_700_000_000 + 256 * 300);
  assert.equal(err[0].pool, 'gw/m'); assert.ok(err[0].failures >= 70); assert.equal(err[0].peak, 0.2); assert.ok(err[0].baseline < 0.02);
  assert.match(err[0].id, /^errors:gw\/m:failRate@/);
  assert.ok(!inc.some(i => i.pool === 'gw/quiet'), 'a steady model has no incident');
  assert.equal(severityOf(err[0]), 'sev2');
  assert.equal(severityOf({ symptom: 'errors', failures: 6, peak: 0.6 }), 'sev1');
  assert.equal(severityOf({ symptom: 'errors', failures: 6, peak: 0.03, baseline: 0.01 }), 'sev3');
});

test('detectGateway: small counts are not incidents; no gateway records give nothing; targets', () => {
  // one failure in a window of two requests, now and then: high rates, tiny counts
  const s = new MemStore();
  gatewayDay(s, { reqs: () => 2, fail: i => (i % 40 === 0 ? 0.5 : 0) , lat: i => (i % 40 === 0 ? 30 : 2) });
  assert.deepEqual(Detect.detectGateway(s, {}), [], 'p99 of 2 requests and single failures are noise');
  assert.deepEqual(Detect.detectGateway(new MemStore(), {}), []);
  const t = new MemStore();
  gatewayDay(t, { lat: i => (i === 100 || i === 101 ? 7 : 2) });
  const hit = Detect.detectGateway(t, { targets: { 'gw/m': { latencyP99: 6, failRate: 0.005 } } });
  const lt = hit.filter(i => i.method === 'target' && i.metric === 'latencyP99');
  assert.equal(lt.length, 1); assert.equal(lt[0].limit, 6); assert.equal(lt[0].to - lt[0].from, 600);
  assert.equal(hit.filter(i => i.method === 'target' && i.metric === 'failRate').length, 1, 'every window is above a 0.5% target: one run');
  // from: incidents that ended before it are left out
  assert.equal(Detect.detectGateway(t, { from: 1_700_000_000 + 300 * 300, targets: { 'gw/m': { latencyP99: 6 } } }).length, 0);
});

test('diagnose: an errors incident runs every rule without inventing a cause; load uses the same hours the day before', () => {
  const s = new MemStore();
  gatewayDay(s, { fail: i => (i >= 200 && i < 204 ? 0.2 : 0.01) });
  const inc = Detect.detectGateway(s, {}).find(i => i.symptom === 'errors');
  const d = RCA.diagnose(s, inc);
  assert.equal(d.hypotheses.length, 0);
  assert.equal(d.confidence, 'none');
  assert.ok(d.ruledOut.includes('load') && d.ruledOut.includes('change'));
  // traffic follows the day: an evening peak that matches yesterday's evening is not load
  const day = new MemStore(), H = 3600, base = 1_700_006_400;
  const rate = t => ((t % 86400) / H >= 18 ? 3 : 1);
  day.append('gateway', Array.from({ length: 48 }, (_, i) => ({ t: base + i * H, gateway: 'gw', model: 'm', windowS: H, requests: 100, rate: rate(base + i * H), latencyP99: 5 })));
  const eve = base + 24 * H + (18 - (base % 86400) / H + 24) % 24 * H;
  const peak = RCA.diagnose(day, { symptom: 'latency', pool: 'gw/m', metric: 'latencyP99', from: eve, to: eve + 3 * H });
  assert.ok(!peak.hypotheses.some(h => h.rule === 'load'), 'the same evening yesterday was as busy');
  // twice yesterday's evening is load
  day.append('gateway', [1, 2, 3].map(k => ({ t: eve + k * H - 1, gateway: 'gw', model: 'm', windowS: H, requests: 600, rate: 9, latencyP99: 9 })));
  const hot = RCA.diagnose(day, { symptom: 'errors', pool: 'gw/m', metric: 'failRate', from: eve, to: eve + 3 * H });
  const load = hot.hypotheses.find(h => h.rule === 'load');
  assert.ok(load); assert.match(load.evidence[0].what, /same hours the day before/); assert.equal(load.evidence[0].refs[0].kind, 'gateway');
});

test('gateway-stage: the part of the request that grew', () => {
  const mk = (grow) => {
    const s = new MemStore();
    s.append('gateway', Array.from({ length: 60 }, (_, i) => {
      const bad = i >= 50, g = bad ? grow : {};
      return { t: 1_700_000_000 + i * 60, gateway: 'gentd26', model: 'sd-pipeline', windowS: 60, rate: 2, latencyP50: 15 + (g.e2e || 0), latencyP99: 40,
        queueWaitP50: 0.2 + (g.queue || 0), pipelineUpdateP50: 8 + (g.loading || 0), predictP50: 12 + (g.inference || 0), loraLoads: bad && g.loading ? 6 : 2 };
    }));
    return RCA.diagnose(s, { symptom: 'latency', pool: 'gentd26/sd-pipeline', metric: 'latencyP99', from: 1_700_000_000 + 49 * 60, to: 1_700_000_000 + 59 * 60 });
  };
  const inf = mk({ e2e: 10, inference: 9 }).hypotheses.find(h => h.rule === 'gateway-stage');
  assert.ok(inf); assert.equal(inf.targets.stage, 'inference'); assert.equal(inf.likelyCause, 'app');
  assert.match(inf.evidence[0].what, /heavier requests/);
  const ld = mk({ e2e: 10, loading: 8 }).hypotheses.find(h => h.rule === 'gateway-stage');
  assert.equal(ld.targets.stage, 'loading'); assert.match(ld.evidence[0].what, /loads per window 2 → 6/);
  assert.equal(mk({ e2e: 10, queue: 9 }).hypotheses.find(h => h.rule === 'gateway-stage').targets.stage, 'queue');
  assert.equal(mk({ e2e: 10, queue: 0.05 }).hypotheses.find(h => h.rule === 'gateway-stage'), undefined, 'a stage that barely moved explains nothing');
  assert.equal(mk({}).hypotheses.find(h => h.rule === 'gateway-stage'), undefined, 'no added latency');
});

test('CLI: import a GenTD26 directory, then detect; a file or an empty directory is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gentd26-')), data = path.join(dir, 'data'), store = path.join(dir, 'store');
  fs.mkdirSync(data);
  for (const [n, txt] of Object.entries(files())) fs.writeFileSync(path.join(data, n), txt);
  const out = JSON.parse(execFileSync(process.execPath, [cli, 'data', 'import', 'gentd26', data, '--store', store, '--json'], { encoding: 'utf8' }));
  const by = out.imported || out;
  assert.ok(JSON.stringify(by).includes('gateway'));
  const sum = JSON.parse(execFileSync(process.execPath, [cli, 'data', 'summary', '--store', store, '--json'], { encoding: 'utf8' })).summary;
  assert.equal(sum.device.records, 90);
  assert.ok(sum.gateway.records >= 60);
  const det = JSON.parse(execFileSync(process.execPath, [cli, 'rca', 'detect', '--store', store, '--json'], { encoding: 'utf8' }));
  assert.ok(Array.isArray(det.incidents));
  const bad = spawnSync(process.execPath, [cli, 'data', 'import', 'gentd26', path.join(data, 'qps.csv'), '--store', store], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0); assert.match(bad.stderr, /directory of GenTD26/);
  const empty = path.join(dir, 'empty'); fs.mkdirSync(empty);
  const none = spawnSync(process.execPath, [cli, 'data', 'import', 'gentd26', empty, '--store', store], { encoding: 'utf8' });
  assert.notEqual(none.status, 0); assert.match(none.stderr, /none of GenTD26's files/);
  fs.rmSync(dir, { recursive: true, force: true });
});
