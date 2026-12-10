// Your own tools → the data layer, without code: a mapping file turns JSON, JSON lines, CSV or Prometheus text from an
// in-house tool, a vendor fabric manager, a memory appliance or a CMDB into records of any kind the schema knows, and
// checks each against it. `fleetops data import custom FILE --map MAP` stores them; `--dry-run` shows what it would.
//
// A mapping (YAML or JSON):
//   kind: port                      # the record kind (src/schema.mjs)
//   format: json                    # json | jsonl | csv | prometheus; by default from the file's extension or content
//   records: data.ports             # json: the dot path to the array of rows ('' or absent: the document, or its only array)
//   source: ufm-export              # the records' `source` (default: custom)
//   fields:                         # record field ← the row
//     switch: device.name           #   a dot path into the row (CSV: the column name)
//     port: { from: port_num, type: number }
//     t: { from: ts, type: time }   #   epoch s or ms, or an ISO time; without a t field, --t or the file's time
//     symbolErrors: { from: counters.symbol_err, type: number, default: 0 }
//     rxBytes: { from: rx_kb, scale: 1024 }
//     state: { from: oper, map: { '1': up, '2': down } }
//     site: { value: dc-west }      #   a constant
//   where: { field: oper, equals: '1' }   # keep only rows where the field equals (or `in: [..]`) the value
//   # prometheus: one record per distinct set of `labels`, its fields from `metrics` (metric name → field)
//   labels: { switch: hostname, port: port }
//   metrics: { ufm_port_symbol_errors_total: symbolErrors, ufm_port_rx_bytes_total: rxBytes }
import { parsePrometheus } from '../../../gpu-health/src/ingest.mjs';
import { parseYaml } from '../../../gpu-health/src/yaml.mjs';
import { KINDS, validate } from '../schema.mjs';
import { toEpoch } from './time.mjs';

export function loadMapping(text) {
  const t = String(text).trim();
  const m = t.startsWith('{') ? JSON.parse(t) : parseYaml(t);
  const errs = [];
  if (!m || typeof m !== 'object') return { errors: ['the mapping is not an object'] };
  if (!m.kind || !KINDS[m.kind]) errs.push(`kind "${m.kind}" is not a record kind: one of ${Object.keys(KINDS).join(', ')}`);
  if (m.format && !['json', 'jsonl', 'csv', 'prometheus'].includes(m.format)) errs.push(`format "${m.format}" is not json, jsonl, csv or prometheus`);
  if (m.format === 'prometheus' || m.metrics) {
    if (!m.metrics || typeof m.metrics !== 'object' || !Object.keys(m.metrics).length) errs.push('prometheus needs metrics: { metric_name: field }');
  } else if (!m.fields || typeof m.fields !== 'object' || !Object.keys(m.fields).length) errs.push('fields: { field: source } is required');
  for (const [k, spec] of Object.entries(m.fields || {})) {
    if (spec == null || (typeof spec === 'object' && spec.from == null && !('value' in spec))) errs.push(`fields.${k}: give a source path, { from: … } or { value: … }`);
    if (spec && typeof spec === 'object' && spec.type && !['number', 'string', 'time', 'bool'].includes(spec.type)) errs.push(`fields.${k}: type "${spec.type}" is not number, string, time or bool`);
  }
  // the required fields of the kind must come from somewhere (t can come from the file)
  const given = new Set([...Object.keys(m.fields || {}), ...Object.values(m.labels ? Object.keys(m.labels) : []), ...Object.values(m.metrics || {})]);
  if (m.kind && KINDS[m.kind]) for (const f of KINDS[m.kind]) if (!given.has(f)) errs.push(`${m.kind} needs ${f}: map it in fields${m.metrics ? ', labels or metrics' : ''}`);
  return errs.length ? { errors: errs } : { mapping: m };
}

const get = (row, p) => {
  if (p == null || p === '') return row;
  if (row && Object.prototype.hasOwnProperty.call(row, p)) return row[p];   // CSV columns and keys with dots
  return String(p).split('.').reduce((o, k) => (o == null ? undefined : Array.isArray(o) && /^\d+$/.test(k) ? o[+k] : o[k]), row);
};

function convert(v, spec) {
  if (v === undefined || v === null || v === '') return spec.default;
  if (spec.map) { const k = String(v); v = Object.prototype.hasOwnProperty.call(spec.map, k) ? spec.map[k] : spec.default ?? v; }
  switch (spec.type) {
    case 'number': { const n = typeof v === 'number' ? v : +String(v).replace(/,/g, ''); return Number.isFinite(n) ? n * (spec.scale ?? 1) : spec.default; }
    case 'time': { const n = typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v)) ? +v : null; return n != null ? (n > 1e12 ? Math.floor(n / 1000) : n) : toEpoch(v); }
    case 'bool': return v === true || /^(1|true|yes|up|on)$/i.test(String(v));
    case 'string': return String(v);
    default: return spec.scale != null && Number.isFinite(+v) ? +v * spec.scale : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? +v : v;
  }
}

function csvRows(text) {
  const rows = [], lines = [];
  let cur = [''], q = false, row = [];
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"' && s[i + 1] === '"') { cur[0] += '"'; i++; } else if (c === '"') q = false; else cur[0] += c; continue; }
    if (c === '"') q = true;
    else if (c === ',') { row.push(cur[0]); cur = ['']; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur[0]); cur = ['']; if (row.some(x => x !== '')) lines.push(row); row = []; }
    else cur[0] += c;
  }
  row.push(cur[0]); if (row.some(x => x !== '')) lines.push(row);
  const [head, ...body] = lines;
  for (const r of body) rows.push(Object.fromEntries(head.map((h, i) => [h.trim(), r[i]])));
  return rows;
}

function formatOf(text, m, file) {
  if (m.format) return m.format;
  if (m.metrics) return 'prometheus';
  if (/\.csv$/i.test(file || '')) return 'csv';
  if (/\.jsonl$/i.test(file || '')) return 'jsonl';
  const t = String(text).trimStart();
  if (t.startsWith('[') || t.startsWith('{')) { try { JSON.parse(t); return 'json'; } catch { return 'jsonl'; } }
  return 'csv';
}

// The rows of the input (prometheus: one row per distinct set of mapped labels, metrics as fields)
function rowsOf(text, m, file) {
  const fmt = formatOf(text, m, file);
  if (fmt === 'csv') return csvRows(text);
  if (fmt === 'jsonl') return String(text).split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
  if (fmt === 'json') {
    const doc = JSON.parse(text);
    let rows = m.records ? get(doc, m.records) : doc;
    if (!Array.isArray(rows) && rows && typeof rows === 'object' && !m.records) { const arrays = Object.values(rows).filter(Array.isArray); rows = arrays.length === 1 ? arrays[0] : [rows]; }
    if (!Array.isArray(rows)) throw new Error(`records: "${m.records}" is not an array in the input`);
    return rows;
  }
  // prometheus
  const labels = m.labels || {}, groups = new Map();
  for (const s of parsePrometheus(text)) {
    const field = m.metrics[s.name];
    if (!field) continue;
    const id = Object.fromEntries(Object.entries(labels).map(([f, l]) => [f, s.labels[l]]));
    if (Object.values(id).some(v => v == null)) continue;
    const k = JSON.stringify(id);
    if (!groups.has(k)) groups.set(k, { ...id });
    const g = groups.get(k); g[field] = (g[field] || 0) + s.value;
  }
  return [...groups.values()];
}

// The input as records of the mapping's kind: { records, rejected: [{ row, errors }], rows }
export function mapRecords(text, mapping, { t, file } = {}) {
  const m = mapping, rows = rowsOf(text, m, file), records = [], rejected = [];
  const where = m.where;
  rows.forEach((row, i) => {
    if (where) {
      const v = get(row, where.field);
      if ('equals' in where && String(v) !== String(where.equals)) return;
      if (Array.isArray(where.in) && !where.in.map(String).includes(String(v))) return;
    }
    const r = {};
    if (m.metrics) Object.assign(r, row);   // prometheus rows already carry the mapped fields
    for (const [f, raw] of Object.entries(m.fields || {})) {
      const spec = typeof raw === 'object' && raw !== null ? raw : { from: raw };
      const v = 'value' in spec ? spec.value : convert(get(row, spec.from), spec);
      if (v !== undefined) r[f] = v;
    }
    if (r.t == null && t != null) r.t = t;
    if (!r.source) r.source = m.source || 'custom';
    const errors = validate(m.kind, r);
    if (errors.length) rejected.push({ row: i + 1, errors }); else records.push(r);
  });
  return { records, rejected, rows: rows.length };
}
