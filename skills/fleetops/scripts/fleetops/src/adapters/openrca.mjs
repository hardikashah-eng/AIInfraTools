// OpenRCA (Microsoft, ICLR 2025): telemetry of a running system with labeled failures, for root-cause accuracy.
// https://github.com/microsoft/OpenRCA · telemetry: the Google Drive folder its README links.
//
// A system's folder (dataset/Bank, dataset/Telecom, dataset/Market/cloudbed-1) holds
//   record.csv   the labeled failures: level, component, timestamp (epoch s), datetime (local time), reason
//   query.csv    the tasks: a natural-language window ("March 4, 2021, 14:30 to 15:00") and the scoring points
//   telemetry/<YYYY_MM_DD>/metric/metric_container.csv   timestamp, cmdb_id, kpi_name, value  (one KPI of one component)
//                          metric/metric_app.csv         timestamp, rr, sr, cnt, mrt, tc     (a service test: success rate, latency)
//                          trace/trace_span.csv          timestamp (ms), cmdb_id, parent_id, span_id, trace_id, duration (ms)
//                          log/log_service.csv           log_id, timestamp, cmdb_id, log_name, value (the line)
// The per-minute rollups the dataset script writes (trace_per_minute, log_per_minute, metric_kpi_failure_windows,
// metric_app; exported to CSV with DuckDB) are read too.
//
// Everything becomes `metric` records, one per component, series and minute: { t, component, metric, family, value }.
// Families say what kind of fault a series shows (src/localize.mjs ranks on them). Only the KPIs that name a fault are
// kept by default (CPU, memory, JVM, disk, file system, network); `all` keeps every KPI as family `other`.
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

// KPI name → fault family. Order matters: JVM before CPU and memory.
export const KPI_FAMILIES = [
  ['jvm-cpu', /JVM_JVM_CPULoad$/],
  ['jvm-heap', /HeapMemoryUsed$|HeapMemoryUsage$|JVMMemoryUsedPercent$/],
  ['cpu', /OSLinux-CPU_CPU_CPUCpuUtil$|_CpuPercent$|CPU_CPUUserTime$/],
  ['memory', /MEMUsedMemPerc$|NoCacheMemPerc$|_MemPercent$/],
  ['disk-io', /LOCALDISK-sd\w?_DSK(Read|RTps|PercentBusy)$/],
  ['disk-space', /FILESYSTEM_.*_FS(Capacity|UsedSpace)$/],
  ['network', /NETWORK_\w+_NET(PacketsIn|PacketsOut|KBTotalPerSec|InErr|OutErr)$|TCP-(FIN|CLOSE)-WAIT$|_Network(Rx|Tx)Bytes$/],
];
export const familyOf = name => { for (const [f, re] of KPI_FAMILIES) if (re.test(name)) return f; return null; };
// a log line that reports a failure
export const ERROR_LINE = /error|exception|fail|oom|outofmemory|refused|timeout/i;

// ---- CSV, streamed (log lines carry commas, quotes and newlines) ------------------------------------------------------
// RFC 4180 records as arrays of cells, the header included: a quoted cell keeps its commas, doubled quotes and line
// breaks; a record of blank cells only (an empty or whitespace line) is skipped. A UTF-8 byte order mark is trimmed
// with the header (trim() removes U+FEFF). fleetops' other CSV importers read through this too.
export function* csvRecords(chunks) {
  let row = [], cell = '', q = false, pending = '';
  const emit = function* () { row.push(cell); cell = ''; const r = row; row = []; if (r.every(x => x.trim() === '')) return; yield r; };
  for (const chunk of chunks) {
    const s = pending + chunk; pending = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) {
        if (c === '"') { if (i + 1 === s.length) { pending = '"'; break; } if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n') yield* emit();
      else if (c !== '\r') cell += c;
    }
  }
  if (cell !== '' || row.length) yield* emit();
}
// the same records as objects keyed by the (trimmed) header
export function* csvRows(chunks) {
  let header = null;
  for (const r of csvRecords(chunks)) {
    if (!header) { header = r.map(h => h.trim()); continue; }
    yield Object.fromEntries(header.map((h, i) => [h, r[i] ?? '']));
  }
}
export function* fileChunks(f, size = 1 << 22) {
  const fd = fs.openSync(f, 'r'), buf = Buffer.alloc(size), dec = new StringDecoder('utf8'); // keeps split characters whole
  try {
    for (let n; (n = fs.readSync(fd, buf, 0, size, null));) yield dec.write(buf.subarray(0, n));
    const tail = dec.end();
    if (tail) yield tail;
  } finally { fs.closeSync(fd); }
}
const rowsOf = f => csvRows(fileChunks(f));
const num = v => { const x = Number(v); return v === '' || v == null || !Number.isFinite(x) ? null : x; };
const sec = t => (t > 1e11 ? Math.floor(t / 1000) : t);
const minute = t => Math.floor(sec(t) / 60) * 60;
const q = (xs, p) => { if (!xs.length) return null; const s = xs.slice().sort((a, b) => a - b); const i = (s.length - 1) * p, lo = Math.floor(i); return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo); };

// ---- telemetry → metric records -------------------------------------------------------------------------------------
export function* kpis(f, { all = false } = {}) {
  for (const r of rowsOf(f)) {
    const t = num(r.timestamp), v = num(r.value);
    if (t == null || v == null || !r.cmdb_id || !r.kpi_name) continue;
    const family = familyOf(r.kpi_name) || (all ? 'other' : null);
    if (family) yield { t: minute(t), component: r.cmdb_id, metric: r.kpi_name, family, value: v, source: 'openrca' };
  }
}
export function* app(f) {
  for (const r of rowsOf(f)) {
    const t = num(r.timestamp);
    if (t == null || !r.tc) continue;
    for (const [k, name] of [['sr', 'app.successRate'], ['mrt', 'app.meanResponseMs'], ['cnt', 'app.requests']]) {
      const v = num(r[k]);
      if (v != null) yield { t: minute(t), component: r.tc, metric: name, family: 'traffic', value: v, source: 'openrca' };
    }
  }
}
// raw spans: per minute and component, count and p95 duration (ms)
export function spans(f) {
  const by = new Map();
  for (const r of rowsOf(f)) {
    const t = num(r.timestamp), d = num(r.duration);
    if (t == null || d == null || !r.cmdb_id) continue;
    const k = `${minute(t)}|${r.cmdb_id}`;
    let a = by.get(k); if (!a) by.set(k, a = []); a.push(d);
  }
  return [...by.entries()].flatMap(([k, ds]) => { const [t, c] = k.split('|'); return spanRecords(+t, c, ds.length, q(ds, 0.95)); });
}
const spanRecords = (t, component, n, p95) => [
  { t, component, metric: 'span.count', family: 'traffic', value: n, source: 'openrca' },
  ...(p95 != null ? [{ t, component, metric: 'span.p95Ms', family: 'latency', value: p95, source: 'openrca' }] : []),
];
// raw logs: per minute and component, lines and lines that report a failure
export function logs(f) {
  const by = new Map();
  for (const r of rowsOf(f)) {
    const t = num(r.timestamp);
    if (t == null || !r.cmdb_id) continue;
    const k = `${minute(t)}|${r.cmdb_id}`;
    let a = by.get(k); if (!a) by.set(k, a = { lines: 0, errors: 0 }); a.lines++; if (ERROR_LINE.test(r.value || '')) a.errors++;
  }
  return [...by.entries()].flatMap(([k, a]) => { const [t, c] = k.split('|'); return logRecords(+t, c, a.lines, a.errors); });
}
const logRecords = (t, component, lines, errors) => [
  { t, component, metric: 'log.lines', family: 'traffic', value: lines, source: 'openrca' },
  { t, component, metric: 'log.errorLines', family: 'errors', value: errors, source: 'openrca' },
];
// the dataset script's rollups (minute, cmdb_id, spans, duration_p95 | duration_p50_p95_p99 "[a, b, c]")
export function* spanRollup(f) {
  for (const r of rowsOf(f)) {
    const t = num(r.minute), n = num(r.spans);
    if (t == null || !r.cmdb_id) continue;
    let p95 = num(r.duration_p95);
    if (p95 == null && r.duration_p50_p95_p99) { const xs = String(r.duration_p50_p95_p99).replace(/[[\]]/g, '').split(',').map(x => num(x.trim())); p95 = xs[1] ?? null; }
    yield* spanRecords(minute(t), r.cmdb_id, n ?? 0, p95);
  }
}
// per minute and component (log_name summed)
export function logRollup(f) {
  const by = new Map();
  for (const r of rowsOf(f)) {
    const t = num(r.minute);
    if (t == null || !r.cmdb_id) continue;
    const k = `${minute(t)}|${r.cmdb_id}`;
    let a = by.get(k); if (!a) by.set(k, a = { lines: 0, errors: 0 }); a.lines += num(r.lines) || 0; a.errors += num(r.error_lines) || 0;
  }
  return [...by.entries()].flatMap(([k, a]) => { const [t, c] = k.split('|'); return logRecords(+t, c, a.lines, a.errors); });
}

// Which reader a CSV needs, from its header.
export function kindOf(f) {
  const head = fs.readFileSync(f, { encoding: 'utf8', flag: 'r' }).slice(0, 4096).split(/\r?\n/)[0].replace(/"/g, '').split(',').map(s => s.trim());
  const has = (...k) => k.every(x => head.includes(x));
  if (has('timestamp', 'cmdb_id', 'kpi_name', 'value')) return 'kpi';
  if (has('timestamp', 'tc', 'sr')) return 'app';
  if (has('timestamp', 'cmdb_id', 'span_id', 'duration')) return 'spans';
  if (has('timestamp', 'cmdb_id', 'log_name', 'value')) return 'logs';
  if (has('minute', 'cmdb_id', 'spans')) return 'span-rollup';
  if (has('minute', 'cmdb_id', 'error_lines')) return 'log-rollup';
  if (has('component', 'timestamp', 'reason')) return 'record';
  if (has('task_index', 'instruction', 'scoring_points')) return 'query';
  return null;
}
const walk = d => fs.statSync(d).isDirectory() ? fs.readdirSync(d).sort().flatMap(x => walk(path.join(d, x))) : [d];
export const walkCsv = d => walk(d).filter(f => /\.csv$/i.test(f));

// Every telemetry file under dir (or the file itself), as batches of metric records: put(records) is called per file.
export function importTelemetry(target, put, { all = false, batch = 50000 } = {}) {
  const files = walkCsv(target), seen = {};
  for (const f of files) {
    const k = kindOf(f);
    if (!k || k === 'record' || k === 'query') continue;
    seen[k] = (seen[k] || 0) + 1;
    const it = k === 'kpi' ? kpis(f, { all }) : k === 'app' ? app(f) : k === 'spans' ? spans(f) : k === 'logs' ? logs(f) : k === 'span-rollup' ? spanRollup(f) : logRollup(f);
    let b = [];
    for (const r of it) { b.push(r); if (b.length >= batch) { put(b); b = []; } }
    if (b.length) put(b);
  }
  return seen;
}

// ---- labels ---------------------------------------------------------------------------------------------------------
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// OpenRCA writes local times. The offset is record.csv's own: its epoch timestamp minus its datetime read as UTC.
export function offsetOf(records) {
  const offs = records.map(r => num(r.timestamp) - Date.parse(String(r.datetime).replace(' ', 'T') + 'Z') / 1000).filter(Number.isFinite);
  const o = offs.length ? offs.sort((a, b) => a - b)[offs.length >> 1] : 0;
  return Math.round(o / 60) * 60;
}
// The task window's start: the first date and the first time of day in the instruction, in local time.
export function windowStart(instruction, offset) {
  const s = String(instruction);
  const d = /(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2}),?\s+(\d{4})/i.exec(s);
  const tm = /\b(\d{1,2}):(\d{2})\b/.exec(s);
  if (!d || !tm) return null;
  const local = Date.UTC(+d[3], MONTHS.indexOf(d[1].toLowerCase()), +d[2], +tm[1], +tm[2]) / 1000;
  return local + offset;
}
// What a task asks, from its scoring points.
export const asksOf = scoring => ['time', 'component', 'reason'].filter(k => (k === 'time' ? /occurrence time/ : k === 'component' ? /root cause component/ : /root cause reason/).test(scoring));
// Predictions in the published RCA-agent's format, in its order: { "1": { "root cause occurrence datetime", "root cause
// component", "root cause reason" }, "2": … }
export function parsePrediction(text, offset) {
  let j = null;
  try { j = JSON.parse(text); } catch { const m = /\{[\s\S]*\}/.exec(String(text)); if (m) { try { j = JSON.parse(m[0]); } catch { j = null; } } }
  if (!j || typeof j !== 'object') return [];
  return Object.keys(j).sort((a, b) => (+a || 0) - (+b || 0)).map(k => j[k]).filter(p => p && typeof p === 'object').map(p => {
    const dt = p['root cause occurrence datetime'];
    const t = dt ? Date.parse(String(dt).trim().replace(' ', 'T') + 'Z') / 1000 + offset : null;
    return { component: p['root cause component'] ?? null, reason: p['root cause reason'] ?? null, time: Number.isFinite(t) ? t : null };
  });
}

// record.csv + query.csv (+ a baseline's predictions) → rca eval labels, one per task.
//   window: the 30-minute block the task names; its failures are the records inside it, in time order.
export function labels(recordCsv, queryCsv, { system = 'openrca', windowS = 1800, baselineCsv = null } = {}) {
  const recs = [...csvRows([recordCsv])], tasks = [...csvRows([queryCsv])], offset = offsetOf(recs);
  const base = new Map();
  if (baselineCsv) for (const b of csvRows([baselineCsv])) base.set(String(b.instruction).trim(), b.prediction);
  const out = [], unmatched = [];
  tasks.forEach((q, i) => {
    const from = windowStart(q.instruction, offset);
    const inWin = from == null ? [] : recs.filter(r => num(r.timestamp) >= from && num(r.timestamp) < from + windowS).sort((a, b) => num(a.timestamp) - num(b.timestamp));
    if (!inWin.length) { unmatched.push({ row: i + 1, task: q.task_index }); return; }
    const b = base.get(String(q.instruction).trim());
    out.push({ id: `openrca:${system}:${i + 1}`, task: q.task_index, incident: { symptom: 'service-failure', from, to: from + windowS, system },
      cause: 'component-fault', failures: inWin.map(r => ({ component: r.component, reason: r.reason, time: num(r.timestamp) })), asks: asksOf(q.scoring_points),
      ...(b != null ? { baseline: parsePrediction(b, offset) } : {}) });
  });
  return { labels: out, unmatched, offset };
}
