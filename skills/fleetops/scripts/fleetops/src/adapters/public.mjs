// Other public traces.
//   Azure LLM inference traces (Azure/AzurePublicDataset, CC BY 4.0): TIMESTAMP, ContextTokens, GeneratedTokens → request
//   MLPerf Inference results (mlcommons/inference_results_v*): mlperf_log_summary.txt from a Server run → benchmark
//   AcmeTrace (InternLM/AcmeTrace, CC BY 4.0): Shanghai AI Lab LLM-development job traces → job
import { toEpoch } from './time.mjs';

export function azureLlm(text, { pool = 'azure', limit = Infinity } = {}) {
  const lines = String(text).split(/\r?\n/), head = lines[0].split(',').map(s => s.trim().toLowerCase());
  const it = head.indexOf('timestamp'), ii = head.indexOf('contexttokens'), io = head.indexOf('generatedtokens');
  if (it < 0 || ii < 0 || io < 0) throw new Error('expected TIMESTAMP, ContextTokens, GeneratedTokens columns');
  const out = [];
  for (const l of lines.slice(1)) {
    if (!l.trim()) continue;
    const c = l.split(',');
    const t = toEpoch(c[it].replace(/(\.\d{3})\d+/, '$1'));
    if (t == null) continue;
    out.push({ t, pool, isl: +c[ii], osl: +c[io], source: 'azure-llm' });
    if (out.length >= limit) break;
  }
  return out;
}

const GPU_RE = [[/MI325X/i, 'MI325X'], [/MI300X/i, 'MI300X'], [/GB200/i, 'GB200'], [/B200/i, 'B200'], [/GH200/i, 'GH200'], [/H200/i, 'H200'], [/H100/i, 'H100'], [/L40S/i, 'L40S'], [/A100/i, 'A100']];
// One summary file. `path` (results/<system>/<model>/<scenario>/…) gives the system, model and scenario; `meta` overrides.
export function mlperfSummary(text, { path = '', t = 0, meta = {} } = {}) {
  const num = re => { const m = String(text).match(re); return m ? +m[1] : NaN; };
  const ns = re => num(re) / 1e9;
  const parts = path.split('/'), ri = parts.indexOf('results');
  const system = meta.system || (ri >= 0 ? parts[ri + 1] : '');
  const submitter = meta.submitter || (ri > 0 ? parts[ri - 1] : '');
  const model = meta.model || (ri >= 0 ? parts[ri + 2] : '');
  const scenario = meta.scenario || (String(text).match(/Scenario\s*:\s*(\w+)/) || [])[1] || (ri >= 0 ? parts[ri + 3] : '');
  const gpu = meta.gpu || (GPU_RE.find(([re]) => re.test(system)) || [])[1] || '';
  const gpus = meta.gpus || +((system.match(/x(\d+)(?:_|$)/i) || system.match(/(\d+)x/i) || [])[1] || 1);
  const samples = num(/Completed samples per second\s*:\s*([\d.]+)/), tok = num(/Completed tokens per second\s*:\s*([\d.]+)/);
  return {
    t, source: 'mlperf', submitter, system, gpu, gpus, model, scenario, valid: /Result is : VALID/.test(text),
    qps: num(/target_qps\s*:\s*([\d.]+)/) || samples, samplesPerS: samples, tokPerS: tok, oslMean: samples ? tok / samples : NaN,
    ttftP50: ns(/50\.00 percentile first token latency \(ns\)\s*:\s*(\d+)/), ttftP99: ns(/99\.00 percentile first token latency \(ns\)\s*:\s*(\d+)/),
    tpotP50: ns(/50\.00 percentile time to output token \(ns\)\s*:\s*(\d+)/), tpotP99: ns(/99\.00 percentile time to output token \(ns\)\s*:\s*(\d+)/),
    ttftLimit: ns(/ttft_latency \(ns\)\s*:\s*(\d+)/), tpotLimit: ns(/tpot_latency \(ns\)\s*:\s*(\d+)/),
    islMean: meta.islMean, ...(meta.extra || {}),
  };
}

const ACME_STATUS = { COMPLETED: 'ok', FAILED: 'failed', CANCELLED: 'cancelled', TIMEOUT: 'timeout', NODE_FAIL: 'failed' };
export function acme(text, { cluster = 'acme', limit = Infinity } = {}) {
  const lines = String(text).split(/\r?\n/), h = lines[0].split(',');
  const ix = k => h.indexOf(k), out = [];
  for (const l of lines.slice(1)) {
    if (!l.trim()) continue;
    const c = l.split(',');
    const status = ACME_STATUS[c[ix('state')]];
    const end = toEpoch(c[ix('end_time')]);
    if (!status || end == null) continue;
    out.push({ t: end, job: `${cluster}:${c[ix('job_id')]}`, status, cause: c[ix('state')] === 'NODE_FAIL' ? 'infra' : 'unknown', start: toEpoch(c[ix('start_time')]), end,
      gpus: +c[ix('gpu_num')] || 0, nodeCount: +c[ix('node_num')] || 0, type: c[ix('type')], user: c[ix('user')], source: `acme-${cluster}` });
    if (out.length >= limit) break;
  }
  return out;
}

// Alibaba GenTD26 (alibaba/clusterdata, cluster-trace-v2026-GenAI): a Stable Diffusion serving system seen from three
// layers, as one CSV per signal (`timestamp_anon,value,container_ip`, anonymized and time-shifted). `read(name)` returns
// a file's text or null. The container layer becomes, per minute:
//   gateway { gateway: 'gentd26', model: 'sd-pipeline' }: requests/s (qps summed across containers), end-to-end latency
//     p50/p99, gateway queue wait p50/p99 and queue length, pure inference p50, and the base-model, LoRA and ControlNet
//     loads in the minute with their median load time (all seconds);
//   gateway { model: 'api' }: the gateway's API requests/s;
//   device { node: container, gpu: '0' }: the pod's GPU duty cycle (sm, 0-1) and GPU memory in use.
// The application trace (lora_request_trace.csv, a different period) becomes gateway { gateway: 'gentd26-app', model:
// checkpoint, and 'all' } per hour: requests/s, failRate over finished requests, exec time p50/p99.
export const GENTD26_FILES = ['qps.csv', 'pipeline_inference_data_anon.csv', 'model_predict_data_anon.csv', 'queue_rt_raw_anon.csv', 'queue_size_raw_anon.csv',
  'pipeline_update_latency_anon.csv', 'basemodel_update_latency_anon.csv', 'lora_update_latency_anon.csv', 'controlnet_latency_data_anon.csv',
  'pod_gpu_duty_cycle_anon.csv', 'pod_gpu_memory_used_bytes_anon.csv', 'lora_request_trace.csv'];
function csvRows(text) {
  if (text == null) return [];
  const lines = String(text).split(/\r?\n/), h = lines[0].split(',').map(s => s.trim());
  return lines.slice(1).filter(l => l.trim()).map(l => { const c = l.split(','); return Object.fromEntries(h.map((k, i) => [k, c[i] ?? ''])); });
}
const quant = (xs, p) => { if (!xs.length) return undefined; const s = xs.slice().sort((a, b) => a - b), i = (s.length - 1) * p, lo = Math.floor(i); return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo); };
const r4 = x => (x == null || !Number.isFinite(x) ? undefined : +x.toFixed(4));
export function gentd26(read, { appWindowS = 3600 } = {}) {
  const num = v => (v === '' || v == null ? NaN : +v);
  const series = name => csvRows(read(name)).map(r => ({ t: num(r.timestamp_anon), v: num(r.value), c: r.container_ip || '', type: r.request_type })).filter(x => Number.isFinite(x.t) && Number.isFinite(x.v));
  const missing = GENTD26_FILES.filter(f => read(f) == null);
  const minute = t => Math.floor(t / 60) * 60 + 60; // a record covers the minute ending at t
  const win = new Map(); // window end → { field: [values] }
  const at = (t, k) => { const w = win.get(t) || win.set(t, {}).get(t); return w[k] || (w[k] = []); };
  // qps: one sample per container and time; average a container's samples in the minute, then sum the containers
  const qps = new Map();
  for (const x of series('qps.csv')) { const key = `${minute(x.t)}|${x.type}|${x.c}`, a = qps.get(key) || qps.set(key, []).get(key); a.push(x.v); }
  for (const [key, vs] of qps) { const [t, type] = key.split('|'); at(+t, type === 'API Requests' ? 'apiRate' : 'rate').push(vs.reduce((s, v) => s + v, 0) / vs.length); }
  const ms = [['pipeline_inference_data_anon.csv', 'e2e'], ['model_predict_data_anon.csv', 'predict'], ['queue_rt_raw_anon.csv', 'queueWait'],
    ['pipeline_update_latency_anon.csv', 'pipelineUpdate'], ['basemodel_update_latency_anon.csv', 'baseModelLoad'], ['lora_update_latency_anon.csv', 'loraLoad'],
    ['controlnet_latency_data_anon.csv', 'controlnetLoad']];
  for (const [f, k] of ms) for (const x of series(f)) at(minute(x.t), k).push(x.v / 1000);
  for (const x of series('queue_size_raw_anon.csv')) at(minute(x.t), 'queued').push(x.v);
  const gateway = [];
  const sum = a => (a ? a.reduce((s, v) => s + v, 0) : undefined);
  for (const t of [...win.keys()].sort((a, b) => a - b)) {
    const w = win.get(t), base = { t, gateway: 'gentd26', windowS: 60, source: 'gentd26' };
    if (w.rate || w.e2e) gateway.push(Object.fromEntries(Object.entries(Object.assign({}, base, { model: 'sd-pipeline',
      rate: r4(sum(w.rate)), latencyP50: r4(quant(w.e2e || [], 0.5)), latencyP99: r4(quant(w.e2e || [], 0.99)), requestsTimed: w.e2e ? w.e2e.length : undefined,
      predictP50: r4(quant(w.predict || [], 0.5)), queueWaitP50: r4(quant(w.queueWait || [], 0.5)), queueWaitP99: r4(quant(w.queueWait || [], 0.99)),
      queued: w.queued ? r4(sum(w.queued) / w.queued.length) : undefined, pipelineUpdateP50: r4(quant(w.pipelineUpdate || [], 0.5)),
      baseModelLoads: w.baseModelLoad?.length, baseModelLoadP50: r4(quant(w.baseModelLoad || [], 0.5)), loraLoads: w.loraLoad?.length,
      loraLoadP50: r4(quant(w.loraLoad || [], 0.5)), controlnetLoads: w.controlnetLoad?.length, controlnetLoadP50: r4(quant(w.controlnetLoad || [], 0.5)),
    })).filter(([, v]) => v !== undefined)));
    if (w.apiRate) gateway.push(Object.assign({}, base, { model: 'api', rate: r4(sum(w.apiRate)) }));
  }
  // device: the pod's GPU, per minute
  const dev = new Map();
  for (const [f, k] of [['pod_gpu_duty_cycle_anon.csv', 'duty'], ['pod_gpu_memory_used_bytes_anon.csv', 'mem']]) {
    for (const x of series(f)) { if (!x.c) continue; const key = `${minute(x.t)}|${x.c}`, d = dev.get(key) || dev.set(key, { duty: [], mem: [] }).get(key); d[k].push(x.v); }
  }
  const device = [];
  for (const [key, d] of dev) {
    const [t, node] = key.split('|'), avg = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : undefined);
    const duty = avg(d.duty), mem = avg(d.mem);
    device.push(Object.fromEntries(Object.entries({ t: +t, node, gpu: '0', vendor: 'nvidia', kind: 'gpu', sku: '', pod: node,
      sm: duty == null ? undefined : r4(duty / 100), utilSource: duty == null ? undefined : 'gpu-duty-cycle', memUsedGB: mem == null ? undefined : r4(mem / 1e9), source: 'gentd26' }).filter(([, v]) => v !== undefined)));
  }
  device.sort((a, b) => a.t - b.t);
  // the application trace: per checkpoint and window
  const app = new Map(), statuses = {};
  for (const r of csvRows(read('lora_request_trace.csv'))) {
    const t0 = toEpoch(r.gmt_create), st = String(r.predict_status || '').toUpperCase();
    statuses[st] = (statuses[st] || 0) + 1;
    if (t0 == null) continue;
    const t = Math.floor(t0 / appWindowS) * appWindowS + appWindowS, key = `${t}|${r.checkpoint_model_version_id || 'unknown'}`;
    const a = app.get(key) || app.set(key, { n: 0, ok: 0, failed: 0, open: 0, exec: [] }).get(key);
    a.n++;
    if (st === 'SUCCEED') { a.ok++; if (Number.isFinite(num(r.exec_time_seconds))) a.exec.push(num(r.exec_time_seconds)); } else if (st === 'FAILED') a.failed++; else a.open++;
  }
  // and every checkpoint together, per window (most checkpoints see a few requests a window: too few to watch alone)
  const all = new Map();
  for (const [key, a] of app) { const t = key.split('|')[0], b = all.get(t) || all.set(t, { n: 0, ok: 0, failed: 0, open: 0, exec: [] }).get(t); b.n += a.n; b.ok += a.ok; b.failed += a.failed; b.open += a.open; b.exec.push(...a.exec); }
  for (const [t, a] of all) app.set(`${t}|all`, a);
  for (const [key, a] of [...app.entries()].sort((x, y) => +x[0].split('|')[0] - +y[0].split('|')[0])) {
    const [t, model] = key.split('|'), done = a.ok + a.failed;
    gateway.push(Object.fromEntries(Object.entries({ t: +t, gateway: 'gentd26-app', model, windowS: appWindowS, source: 'gentd26', requests: a.n, rate: r4(a.n / appWindowS),
      failed: a.failed, unfinished: a.open || undefined, failRate: done ? r4(a.failed / done) : undefined, latencyP50: r4(quant(a.exec, 0.5)), latencyP99: r4(quant(a.exec, 0.99)) }).filter(([, v]) => v !== undefined)));
  }
  return { gateway, device, missing, statuses };
}
