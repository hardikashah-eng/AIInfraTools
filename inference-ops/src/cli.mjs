// Shared helpers for the inference-ops commands: arguments, input formats (JSON, JSON lines, CSV, a YAML subset,
// Prometheus text), a Prometheus query, tables and output. No dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const require = createRequire(import.meta.url);

// A wrong or missing argument: the dispatcher prints the message and the command's usage, and exits 2.
export class UsageError extends Error {}

// --key value, --key=value, --flag (listed in bool), repeated keys collected when listed in multi; the rest in _.
export function parseArgs(argv, { bool = [], multi = [] } = {}) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--') || a === '--') { o._.push(a); continue; }
    let k = a.slice(2), v;
    const eq = k.indexOf('=');
    if (eq >= 0) { v = k.slice(eq + 1); k = k.slice(0, eq); }
    else if (bool.includes(k) || k === 'json' || k === 'help') v = true;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) v = argv[++i];
    else v = true;
    if (multi.includes(k)) (o[k] = o[k] || []).push(v);
    else o[k] = v;
  }
  return o;
}

export function need(o, ...keys) {
  const miss = keys.filter(k => o[k] === undefined || o[k] === true || o[k] === '');
  if (miss.length) throw new UsageError(`missing ${miss.map(k => '--' + k).join(', ')}`);
}

// a number argument: a default when absent, a usage error when not a finite number. Number('') and Number(' ') are 0
// (ECMA-262 StringToNumber reads an empty or blank string as 0), so a blank value is refused before Number reads it.
export function num(o, k, def) {
  if (o[k] === undefined) return def;
  const v = Number(o[k]);
  if (o[k] === true || String(o[k]).trim() === '' || !Number.isFinite(v)) throw new UsageError(`--${k} takes a number (got ${JSON.stringify(o[k])})`);
  return v;
}

// A UTF-8 byte order mark at the start of a file is not part of its content: RFC 8259 section 8.1 lets a JSON parser ignore
// it, and YAML 1.2 section 5.2 allows one at the start of a stream (both from memory). Windows PowerShell 5.1's
// -Encoding UTF8 and Notepad's "UTF-8 with BOM" write one; Node keeps it as U+FEFF, which JSON.parse rejects and which
// shifts the first YAML line one column right. One leading U+FEFF is dropped; anything else is left to the parser.
export const stripBom = t => (typeof t === 'string' && t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);
export const readText = f => stripBom(f === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(f, 'utf8'));

const numeric = s => (s !== '' && /^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s.trim()) ? Number(s) : s);

// RFC 4180 CSV with a header row; numbers become numbers
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(x => x !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some(x => x !== '')) rows.push(row);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => Object.fromEntries(head.map((h, j) => [h, numeric((r[j] ?? '').trim())])));
}

// JSON (an array, or an object), JSON lines, or CSV, by extension and then by content
export function parseRecords(text, name = '') {
  const t = text.trim();
  if (!t) return [];
  if (/\.csv$/i.test(name)) return parseCsv(text);
  if (/\.ya?ml$/i.test(name)) return parseYaml(text);
  if (!/\.jsonl$/i.test(name) && (t[0] === '[' || t[0] === '{')) {
    try { return JSON.parse(t); } catch (e) { if (t[0] === '[') throw new Error(`${name || 'input'}: ${e.message}`); }
  }
  if (t[0] === '{') {
    return t.split('\n').map((l, i) => {
      if (!l.trim()) return null;
      try { return JSON.parse(l); } catch (e) { throw new Error(`${name || 'input'} line ${i + 1}: ${e.message}`); }
    }).filter(Boolean);
  }
  return parseCsv(text);
}

export const readRecords = f => parseRecords(readText(f), f);

// ---- a YAML subset: block maps and lists, scalars, flow [..] and {..}, comments, | and > blocks. Enough for
// LiteLLM, vLLM and Kubernetes configs; anchors, tags and multi-document streams are not supported.
function yamlScalar(s) {
  s = s.trim();
  if (s === '' || s === '~' || s === 'null' || s === 'Null' || s === 'NULL') return null;
  if (/^(true|True|TRUE)$/.test(s)) return true;
  if (/^(false|False|FALSE)$/.test(s)) return false;
  if (s[0] === '"') return JSON.parse(s);
  if (s[0] === "'") return s.slice(1, -1).replace(/''/g, "'");
  if (s[0] === '[' || s[0] === '{') return yamlFlow(s);
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) && !/^0\d/.test(s)) return Number(s);
  return s;
}

function yamlFlow(s) {
  let i = 0;
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const value = () => {
    ws();
    if (s[i] === '[') {
      i++; const a = [];
      for (ws(); s[i] !== ']'; ws()) { a.push(value()); ws(); if (s[i] === ',') i++; else if (s[i] !== ']') throw new Error(`YAML flow: expected , or ] in ${s}`); ws(); }
      i++; return a;
    }
    if (s[i] === '{') {
      i++; const m = {};
      for (ws(); s[i] !== '}'; ws()) {
        const k = atom(true); ws();
        if (s[i] !== ':') throw new Error(`YAML flow: expected : in ${s}`);
        i++; m[k] = value(); ws();
        if (s[i] === ',') i++; else if (s[i] !== '}') throw new Error(`YAML flow: expected , or } in ${s}`);
        ws();
      }
      i++; return m;
    }
    return atom(false);
  };
  const atom = key => {
    ws();
    if (s[i] === '"' || s[i] === "'") {
      const qc = s[i]; let j = i + 1;
      while (j < s.length && !(s[j] === qc && s[j - 1] !== '\\')) j++;
      const raw = s.slice(i, j + 1); i = j + 1;
      return qc === '"' ? JSON.parse(raw) : raw.slice(1, -1);
    }
    let j = i;
    while (j < s.length && !(key ? /[:,}\]]/ : /[,}\]]/).test(s[j])) j++;
    const raw = s.slice(i, j); i = j;
    return key ? raw.trim() : yamlScalar(raw);
  };
  const v = value(); ws();
  if (i < s.length) throw new Error(`YAML flow: trailing text in ${s}`);
  return v;
}

const stripComment = l => {
  let q = null;
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c;
    else if (c === '#' && (i === 0 || /\s/.test(l[i - 1]))) return l.slice(0, i);
  }
  return l;
};

// split "key: value" at the first ": " (or a trailing ":") outside quotes
function keyValue(s) {
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") q = c;
    else if (c === ':' && (i === s.length - 1 || s[i + 1] === ' ')) {
      let k = s.slice(0, i).trim();
      if ((k[0] === '"' || k[0] === "'") && k[k.length - 1] === k[0]) k = k.slice(1, -1);
      return [k, s.slice(i + 1).trim()];
    }
    else if (i === 0 && (c === '[' || c === '{')) return null;
  }
  return null;
}

export function parseYaml(text) {
  const raw = stripBom(text).replace(/\t/g, '  ').split(/\r?\n/);
  const lines = [];
  for (let n = 0; n < raw.length; n++) {
    const l = raw[n];
    if (/^\s*(---|\.\.\.)\s*$/.test(l)) continue;
    const body = stripComment(l);
    if (!body.trim()) continue;
    lines.push({ ind: body.search(/\S/), s: body.trim(), n });
  }
  let p = 0;
  const item = l => l.s === '-' || l.s.startsWith('- ');
  const block = (ind, style, n) => {
    // | or > : the following lines indented deeper than ind, from the raw text
    const out = []; let bi = null, last = n;
    for (let k = n + 1; k < raw.length; k++) {
      const l = raw[k];
      if (!l.trim()) { out.push(''); continue; }
      const li = l.search(/\S/);
      if (li <= ind) break;
      if (bi == null) bi = li;
      out.push(l.slice(bi)); last = k;
    }
    while (p < lines.length && lines[p].n <= last) p++;
    while (out.length && out[out.length - 1] === '') out.pop();
    return style[0] === '|' ? out.join('\n') + '\n' : out.join(' ') + '\n';
  };
  const valueAfter = (v, ind, n) => {
    if (v === '|' || v === '|-' || v === '>' || v === '>-') { const b = block(ind, v, n); return v.endsWith('-') ? b.replace(/\n$/, '') : b; }
    if (v !== '') return yamlScalar(v);
    if (p < lines.length && (lines[p].ind > ind || (lines[p].ind === ind && item(lines[p])))) return node(lines[p].ind);
    return null;
  };
  const node = ind => {
    if (item(lines[p])) {
      const a = [];
      while (p < lines.length && lines[p].ind === ind && item(lines[p])) {
        const { s, n } = lines[p];
        const rest = s.slice(1).trim();
        if (!rest) { p++; a.push(p < lines.length && lines[p].ind > ind ? node(lines[p].ind) : null); continue; }
        const kv = keyValue(rest);
        if (kv) {
          // "- key: v" opens a map whose keys sit at the column of "key"
          const col = ind + s.indexOf(rest);
          lines[p] = { ind: col, s: rest, n };
          a.push(node(col));
        } else { p++; a.push(valueAfter(rest, ind, n)); }
      }
      return a;
    }
    const m = {};
    while (p < lines.length && lines[p].ind === ind && !item(lines[p])) {
      const { s, n } = lines[p];
      const kv = keyValue(s);
      if (!kv) throw new Error(`YAML line ${n + 1}: expected "key: value", got "${s}"`);
      p++;
      m[kv[0]] = valueAfter(kv[1], ind, n);
    }
    return m;
  };
  if (!lines.length) return null;
  if (lines.length === 1 && !keyValue(lines[0].s) && !item(lines[0])) return yamlScalar(lines[0].s);
  const v = node(lines[0].ind);
  if (p < lines.length) throw new Error(`YAML line ${lines[p].n + 1}: unexpected indentation`);
  return v;
}

const yamlKey = k => (/^[A-Za-z_][\w./-]*$/.test(k) ? k : JSON.stringify(k));
const yamlStr = v => {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  return /^[A-Za-z_/][\w ./@-]*$/.test(s) && !/^(true|false|null|yes|no|on|off|~)$/i.test(s) && !/[ ]$/.test(s) ? s : JSON.stringify(s);
};

// YAML for plain data (maps, lists, scalars); empty maps and lists are written in flow style
export function toYaml(v, ind = 0) {
  const sp = ' '.repeat(ind);
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return v.map(x => {
      if (x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length) {
        const body = toYaml(x, ind + 2).split('\n');
        return `${sp}- ${body[0].trimStart()}${body.length > 1 ? '\n' + body.slice(1).join('\n') : ''}`;
      }
      return x && typeof x === 'object' && (Array.isArray(x) ? x.length : Object.keys(x).length) ? `${sp}-\n${toYaml(x, ind + 2)}` : `${sp}- ${toYaml(x, 0)}`;
    }).join('\n');
  }
  if (v && typeof v === 'object') {
    const ks = Object.keys(v);
    if (!ks.length) return '{}';
    return ks.map(k => {
      const x = v[k];
      if (x && typeof x === 'object' && (Array.isArray(x) ? x.length : Object.keys(x).length)) return `${sp}${yamlKey(k)}:\n${toYaml(x, Array.isArray(x) ? ind : ind + 2)}`;
      return `${sp}${yamlKey(k)}: ${toYaml(x, 0)}`;
    }).join('\n');
  }
  return yamlStr(v);
}

// ---- Prometheus text exposition: one sample per line, name{labels} value [timestamp]
export function parseProm(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l || l[0] === '#') continue;
    const m = l.match(/^([a-zA-Z_:][\w:]*)(\{(.*)\})?\s+(\S+)/);
    if (!m) continue;
    const labels = {};
    if (m[3]) for (const x of m[3].matchAll(/([a-zA-Z_]\w*)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) labels[x[1]] = x[2].replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c));
    const v = m[4] === '+Inf' ? Infinity : m[4] === '-Inf' ? -Infinity : Number(m[4]);
    if (Number.isNaN(v) && m[4] !== 'NaN') continue;
    out.push({ name: m[1], labels, value: v });
  }
  return out;
}

// sum of the samples of a metric whose labels match (every given label equal); names may omit the _total suffix
export function promSum(samples, name, match = {}) {
  let s = 0, seen = false;
  for (const x of samples) {
    if (x.name !== name && x.name !== name + '_total') continue;
    if (Object.entries(match).some(([k, v]) => x.labels[k] !== v)) continue;
    s += x.value; seen = true;
  }
  return seen ? s : null;
}

// counters from two scrapes: the increase between them (a reset counts from zero)
export function promDelta(before, after, name, match = {}) {
  const a = promSum(after, name, match), b = promSum(before, name, match);
  if (a == null) return null;
  return b == null || a < b ? a : a - b;
}

// an instant query against a Prometheus HTTP API; [{ metric, value }]
export async function promQuery(base, query, { headers = {}, time } = {}) {
  const u = new URL(base.replace(/\/+$/, '') + '/api/v1/query');
  u.searchParams.set('query', query);
  if (time != null) u.searchParams.set('time', String(time));
  const r = await fetch(u, { headers });
  if (!r.ok) throw new Error(`Prometheus ${r.status} for ${query}`);
  const j = await r.json();
  if (j.status !== 'success') throw new Error(`Prometheus: ${j.error || 'query failed'} for ${query}`);
  return (j.data.result || []).map(x => ({ metric: x.metric || {}, value: Number(x.value ? x.value[1] : NaN) }));
}

// ---- output
export const fmt = {
  n: (x, d = 0) => (x == null || !Number.isFinite(x) ? '–' : x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })),
  pct: (x, d = 0) => (x == null || !Number.isFinite(x) ? '–' : (100 * x).toFixed(d) + '%'),
  usd: x => (x == null || !Number.isFinite(x) ? '–' : (x < 0 ? '-$' : '$') + Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: Math.abs(x) < 100 ? 2 : 0, maximumFractionDigits: Math.abs(x) < 100 ? 2 : 0 })),
  gb: x => (x == null || !Number.isFinite(x) ? '–' : x >= 1e12 ? (x / 1e12).toFixed(2) + ' TB' : (x / 1e9).toFixed(x >= 1e11 ? 0 : 1) + ' GB'),
  s: x => (x == null || !Number.isFinite(x) ? '–' : x >= 3600 ? (x / 3600).toFixed(1) + ' h' : x >= 60 ? (x / 60).toFixed(1) + ' min' : x >= 1 ? x.toFixed(1) + ' s' : (x * 1000).toFixed(0) + ' ms'),
};

// columns: [[header, row => text, 'r' for right-aligned], ...]
export function table(rows, cols) {
  const cells = rows.map(r => cols.map(c => String(c[1](r) ?? '')));
  const w = cols.map((c, j) => Math.max(c[0].length, ...cells.map(r => r[j].length)));
  const line = (r, head) => r.map((x, j) => (cols[j][2] === 'r' && !head ? x.padStart(w[j]) : x.padEnd(w[j]))).join('  ').trimEnd();
  return [line(cols.map(c => c[0]), true), line(w.map(n => '-'.repeat(n)), true), ...cells.map(r => line(r))].join('\n');
}

// print JSON (--json) or text, and write --out when given (JSON for .json, YAML for .yaml, the text otherwise)
export function emit(o, result, text) {
  if (o.out && o.out !== true) {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    const body = /\.json$/i.test(o.out) ? JSON.stringify(result, null, 1) + '\n' : /\.ya?ml$/i.test(o.out) ? toYaml(result) + '\n' : (typeof text === 'function' ? text(result) : text) + '\n';
    fs.writeFileSync(o.out, body);
  }
  if (o.json) process.stdout.write(JSON.stringify(result, null, 1) + '\n');
  else process.stdout.write((typeof text === 'function' ? text(result) : text) + '\n');
}

// facts about a sizer catalog model: KV bytes per token (at a context length), weight bytes, shape
export function modelFacts(id, { kvprec = 'bf16', wprec, ctx = 8192, gpu = 'H100' } = {}) {
  const C = require('../../inference-sizer/src/catalog.js'), M = require('../../inference-sizer/src/model.js');
  const md = C.MODELS.find(m => m.id === id);
  if (!md) throw new UsageError(`unknown model "${id}"; one of: ${C.MODELS.map(m => m.id).join(', ')}`);
  const g = C.GPUS.find(x => x.id === gpu) || C.GPUS[0];
  const d = M.derive(Object.assign({}, M.SETTINGS, g, md, { kvprec }, wprec ? { wprec } : {}));
  return {
    id: md.id, name: md.name, layers: md.layers, hidden: md.hidden, params: md.total * 1e9,
    weightBytes: d.Wd + d.We, kvBytesPerToken: M.kvBytes(d, ctx) / ctx, wprec: wprec || md.wprec, kvprec,
  };
}

export function gpuFacts(id) {
  const C = require('../../inference-sizer/src/catalog.js');
  const g = C.GPUS.find(x => x.id === id);
  if (!g) throw new UsageError(`unknown GPU "${id}"; one of: ${C.GPUS.map(x => x.id).join(', ')}`);
  return { id: g.id, label: g.label, hbmBytes: g.hbmGB * 1e9, hbmBW: g.hbmTBs * 1e12, price: g.price };
}
