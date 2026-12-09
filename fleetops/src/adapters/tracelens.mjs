// TraceLens reports → `kernel` records, so kernel time joins the fleet: the job, node and GPUs it ran on, their clocks
// and faults, and the versions that changed between two profiles.
//
// TraceLens (github.com/AMD-AGI/TraceLens, MIT) turns PyTorch, JAX and rocprofv3 traces into a report: an .xlsx
// workbook, or one CSV per sheet with --output_csvs_dir. Read here (sheet → level):
//   gpu_timeline               → timeline    computation, exposed communication and memcpy, idle, total (ms, %)
//   ops_summary_by_category    → category    GEMM, SDPA, elementwise, … (ms, %, count)
//   ops_summary                → op          the top operators by GPU time
//   kernel_summary             → kernel      the top kernels, with their parent op and category
//   GEMM, SDPA_fwd, CONV_fwd, … (sheets with TFLOPS/s) → roofline   achieved TFLOPS/s, TB/s and % of roofline
//   coll_analysis              → collective  per collective and process group: count, time, message size
// Column names are TraceLens's (reference/perf-report-columns, Reporting/generate_perf_report_pytorch.py).
import fs from 'node:fs';
import path from 'node:path';
import { readXlsx } from '../xlsx.mjs';

const num = v => { if (v == null || v === '') return undefined; const n = typeof v === 'number' ? v : +String(v).replace(/,/g, ''); return Number.isFinite(n) ? n : undefined; };
const clean = r => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined && v !== null && v !== ''));

export function csvRows(text) {
  const lines = []; let cur = '', q = false, row = [];
  const s = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"' && s[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; continue; }
    if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cur); cur = ''; if (row.some(x => x !== '')) lines.push(row); row = []; }
    else cur += c;
  }
  row.push(cur); if (row.some(x => x !== '')) lines.push(row);
  const [head = [], ...body] = lines;
  return body.map(r => Object.fromEntries(head.map((h, k) => [h, r[k] ?? ''])));
}

// The report's sheets from a directory of CSVs (--output_csvs_dir) or an .xlsx workbook
export function readReport(target) {
  if (fs.statSync(target).isDirectory()) {
    const out = {};
    for (const f of fs.readdirSync(target)) if (f.endsWith('.csv')) out[f.slice(0, -4)] = csvRows(fs.readFileSync(path.join(target, f), 'utf8'));
    return out;
  }
  return readXlsx(fs.readFileSync(target));
}

// the column whose name starts with `base`, preferring _mean, then the bare name, then _sum
const col = (row, base, prefer = ['_mean', '', '_sum']) => { for (const s of prefer) if (row[base + s] != null && row[base + s] !== '') return row[base + s]; const k = Object.keys(row).find(x => x.startsWith(base)); return k ? row[k] : undefined; };
const firstOf = (row, names) => { for (const n of names) if (row[n] != null && row[n] !== '') return row[n]; return undefined; };

export function tracelens(sheets, { profile, job, node, gpu, rank, t, top = 30 } = {}) {
  if (!profile) throw new Error('tracelens needs a profile name');
  const base = clean({ t, profile, job, node, gpu: gpu != null ? String(gpu) : undefined, rank, source: 'tracelens' });
  const out = [];
  for (const r of sheets.gpu_timeline || []) if (r.type) out.push(clean({ ...base, level: 'timeline', name: r.type, timeMs: num(r['time ms']), pct: num(r.percent) }));
  for (const r of sheets.ops_summary_by_category || []) if (r['op category']) out.push(clean({ ...base, level: 'category', name: r['op category'], count: num(r.Count), timeMs: num(r.total_direct_kernel_time_ms), pct: num(r['Percentage (%)']) }));
  for (const r of (sheets.ops_summary || []).slice(0, top)) if (r.name) out.push(clean({ ...base, level: 'op', name: r.name, count: num(r.Count), timeMs: num(r.total_direct_kernel_time_ms), pct: num(r['Percentage (%)']) }));
  for (const r of (sheets.kernel_summary || []).slice(0, top)) {
    const name = r['Kernel name']; if (!name) continue;
    const us = num(r['Kernel duration (µs)_sum']);
    out.push(clean({ ...base, level: 'kernel', name, op: r['Parent cpu_op'], category: r['Parent op category'], count: num(r['Kernel duration (µs)_count']), timeMs: us != null ? us / 1000 : undefined, pct: num(r['Percent of total time (%)']) }));
  }
  // roofline sheets: any sheet with achieved TFLOPS/s; one record per row (an op with its shapes), largest first
  for (const [sheet, rows] of Object.entries(sheets)) {
    if (!rows.length || !Object.keys(rows[0]).some(k => k.startsWith('TFLOPS/s'))) continue;
    const recs = rows.map(r => {
      const us = num(col(r, 'Kernel Time (µs)', ['_sum', '', '_mean'])), mnk = ['M', 'N', 'K'].filter(d => r[`param: ${d}`] != null && r[`param: ${d}`] !== '').map(d => `${d}=${r[`param: ${d}`]}`).join(' '), shape = mnk || firstOf(r, ['Input Dims']);
      return clean({ ...base, level: 'roofline', sheet, name: r.name || sheet, args: shape != null ? String(shape) : undefined, spec: r['Compute Spec'], timeMs: us != null ? us / 1000 : undefined,
        tflops: num(col(r, 'TFLOPS/s')), tbps: num(col(r, 'TB/s')), rooflinePct: num(col(r, 'Pct Roofline')), flopsPerByte: num(col(r, 'FLOPS/Byte')) });
    }).sort((a, b) => (b.timeMs ?? 0) - (a.timeMs ?? 0)).slice(0, top);
    out.push(...recs);
  }
  for (const r of sheets.coll_analysis || []) {
    const name = r['Collective name']; if (!name) continue;
    const sum = num(r.dur_sum);
    out.push(clean({ ...base, level: 'collective', name, group: r['Process Group Name'], groupSize: num(r['Group size']), rank: num(r.rank) ?? rank, dtype: r.dtype, msgMB: num(r['In msg size (MB)_first']), count: num(r.operation_count), timeMs: sum != null ? sum / 1000 : undefined, meanUs: num(r.dur_mean) }));
  }
  return out;
}
