// RCAEval (Pham et al., WWW '25; github.com/phamquiluan/RCAEval, MIT): 735 failure cases injected into three
// microservice systems (Online Boutique, Sock Shop, Train Ticket), each with its root-cause service, fault type and
// injection time. A case directory holds:
//   metrics.csv     one row per second: time, then <service>_<metric> columns (cpu, mem, diskio, socket, workload,
//                   latency, latency-50, latency-90, error, load)
//   logs.csv        RE2/RE3: timestamp, container_name, message
//   traces.csv      RE2/RE3: one span per row (serviceName, startTimeMillis or startTime, duration, statusCode, …)
//   inject_time.txt the injection time (epoch seconds)
// The Hugging Face copy stores the same files as Parquet; `duckdb -c "COPY (SELECT * FROM 'metrics.parquet') TO
// 'metrics.csv' (HEADER)"` writes the CSV this reads. Everything becomes `metric` records ({ component, metric,
// value, t }): the metrics as they are (averaged per --step), logs and traces as per-step counts, error counts and
// latency, so `fleetops rca localize` can rank the services by what moved.
import fs from 'node:fs';
import path from 'node:path';
import { csvRows } from './tracelens.mjs';
import { maxOf, minOf } from '../stats.mjs';

const num = v => { if (v == null || v === '') return NaN; const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : NaN; };
// seconds from epoch seconds, milliseconds or microseconds
const secs = v => { const n = num(v); if (!Number.isFinite(n)) { const p = Date.parse(v); return Number.isFinite(p) ? p / 1000 : NaN; } return n > 1e14 ? n / 1e6 : n > 1e11 ? n / 1e3 : n; };
const pick = (cols, ...names) => cols.find(c => names.includes(c.toLowerCase())) ?? null;

// `<service>_<metric>`: the service is everything before the first underscore (service names use hyphens)
export function splitColumn(col) {
  const i = col.indexOf('_');
  return i > 0 ? { component: col.slice(0, i), metric: col.slice(i + 1) } : { component: col, metric: 'value' };
}

// A wide metrics table → metric records, averaged per `step` seconds (1 keeps every row).
export function metricsWide(text, { step = 1, source = 'rcaeval' } = {}) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return [];
  const head = lines[0].split(',').map(s => s.trim());
  const ti = head.findIndex(h => ['time', 'timestamp'].includes(h.toLowerCase()));
  if (ti < 0) throw new Error('expected a time (or timestamp) column and <service>_<metric> columns');
  const cols = head.map((h, k) => (k === ti || !h ? null : splitColumn(h)));
  const bins = new Map();
  for (const l of lines.slice(1)) {
    const c = l.split(','), t = secs(c[ti]);
    if (!Number.isFinite(t)) continue;
    const b = step > 1 ? Math.floor(t / step) * step : t;
    if (!bins.has(b)) bins.set(b, cols.map(() => [0, 0]));
    const acc = bins.get(b);
    cols.forEach((col, k) => { if (!col) return; const v = num(c[k]); if (Number.isFinite(v)) { acc[k][0] += v; acc[k][1]++; } });
  }
  const out = [];
  for (const [t, acc] of [...bins.entries()].sort((a, b) => a[0] - b[0])) {
    cols.forEach((col, k) => { if (col && acc[k][1]) out.push({ t, component: col.component, metric: col.metric, value: acc[k][0] / acc[k][1], source }); });
  }
  return out;
}

const ERR = /\b(error|exception|fail(ed|ure)?|fatal|panic|refused|timed? ?out|unavailable)\b|\b5\d\d\b/i;

// logs → per service and step: lines and error-looking lines
export function logsToMetrics(text, { step = 60, source = 'rcaeval-logs' } = {}) {
  const rows = csvRows(text);
  if (!rows.length) return [];
  const cols = Object.keys(rows[0]);
  const tc = pick(cols, 'timestamp', 'time'), sc = pick(cols, 'container_name', 'service', 'container', 'pod', 'cmdb_id'), mc = pick(cols, 'message', 'value', 'log');
  if (!tc || !sc) throw new Error('logs: expected timestamp and container_name (or service) columns');
  const acc = new Map();
  for (const r of rows) {
    const t = secs(r[tc]);
    if (!Number.isFinite(t) || !r[sc]) continue;
    const k = `${Math.floor(t / step) * step}\u0000${r[sc]}`;
    const a = acc.get(k) || acc.set(k, [0, 0]).get(k);
    a[0]++; if (mc && ERR.test(r[mc])) a[1]++;
  }
  const out = [];
  for (const [k, [n, e]] of acc) {
    const [t, component] = k.split('\u0000');
    out.push({ t: +t, component, metric: 'log-lines', value: n, source }, { t: +t, component, metric: 'log-errors', value: e, source });
  }
  return out.sort((a, b) => a.t - b.t);
}

// traces (one span per row) → per service and step: spans, p95 duration and errors
export function tracesToMetrics(text, { step = 60, source = 'rcaeval-traces' } = {}) {
  const rows = csvRows(text);
  if (!rows.length) return [];
  const cols = Object.keys(rows[0]);
  const sc = pick(cols, 'servicename', 'service', 'service_name'), dc = pick(cols, 'duration', 'latency', 'elapsed');
  const tc = pick(cols, 'starttimemillis', 'starttime', 'time', 'timestamp'), ec = pick(cols, 'statuscode', 'status', 'status_code', 'http.status_code');
  if (!sc || !tc) throw new Error('traces: expected serviceName and a start time column');
  const acc = new Map();
  // the column says its unit where it can (startTimeMillis); otherwise the size of the number does
  const unit = /millis/i.test(tc) ? 1e3 : /micros/i.test(tc) ? 1e6 : null;
  for (const r of rows) {
    const t = unit ? num(r[tc]) / unit : secs(r[tc]);
    if (!Number.isFinite(t) || !r[sc]) continue;
    const k = `${Math.floor(t / step) * step}\u0000${r[sc]}`;
    const a = acc.get(k) || acc.set(k, { n: 0, d: [], e: 0 }).get(k);
    a.n++;
    const d = num(r[dc]); if (Number.isFinite(d)) a.d.push(d);
    const s = ec ? String(r[ec]) : ''; if (/^[45]\d\d$/.test(s) || /^(error|2)$/i.test(s)) a.e++;
  }
  const out = [];
  for (const [k, a] of acc) {
    const [t, component] = k.split('\u0000');
    out.push({ t: +t, component, metric: 'trace-spans', value: a.n, source }, { t: +t, component, metric: 'trace-errors', value: a.e, source });
    if (a.d.length) { const s = a.d.sort((x, y) => x - y); out.push({ t: +t, component, metric: 'trace-p95', value: s[Math.min(s.length - 1, Math.floor(0.95 * s.length))], source }); }
  }
  return out.sort((a, b) => a.t - b.t);
}

// `re2ob_checkoutservice_cpu_1` → { suite: 'RE2', system: 'ob', service: 'checkoutservice', fault: 'cpu', repetition: 1 }
export function parseCaseName(name) {
  const m = /^(re\d)([a-z]+)_(.+)_([a-z0-9]+)_(\d+)$/i.exec(String(name));
  return m ? { suite: m[1].toUpperCase(), system: m[2].toLowerCase(), service: m[3], fault: m[4].toLowerCase(), repetition: +m[5] } : null;
}

// One case directory → { records, label }. The label is what `rca eval` scores: the incident starts at the injection
// and runs to the end of the data; the cause is the root-cause service (and the fault, for the record).
export function readCase(dir, { step = 1, logStep = 60 } = {}) {
  const f = n => path.join(dir, n), has = n => fs.existsSync(f(n));
  const metricsFile = ['metrics.csv', 'data.csv', 'simple_metrics.csv'].find(has);
  if (!metricsFile && !has('logs.csv') && !has('traces.csv')) throw new Error(`${dir}: no metrics.csv, logs.csv or traces.csv (export the Parquet files to CSV first)`);
  // concat, not push(...): a case's metrics alone can pass the ~125,000 arguments a spread can carry
  let records = [];
  if (metricsFile) records = records.concat(metricsWide(fs.readFileSync(f(metricsFile), 'utf8'), { step }));
  if (has('logs.csv')) records = records.concat(logsToMetrics(fs.readFileSync(f('logs.csv'), 'utf8'), { step: logStep }));
  if (has('traces.csv')) records = records.concat(tracesToMetrics(fs.readFileSync(f('traces.csv'), 'utf8'), { step: logStep }));
  const name = path.basename(path.resolve(dir)), meta = parseCaseName(name);
  const inject = has('inject_time.txt') ? secs(fs.readFileSync(f('inject_time.txt'), 'utf8').trim()) : NaN;
  const ts = records.map(r => r.t), end = ts.length ? maxOf(ts) : NaN, start = ts.length ? minOf(ts) : NaN;
  const label = meta && Number.isFinite(inject) ? { incident: { id: name, symptom: 'service', from: inject, to: end, start }, cause: 'component', component: meta.service, fault: meta.fault } : null;
  return { case: name, meta, inject: Number.isFinite(inject) ? inject : null, start, end, records, label };
}
