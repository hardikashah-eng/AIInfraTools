// ClusterProof contracts: what a GPU cluster provider promised a tenant, as a versioned file a program can check.
//
//   kind: clusterproof.contract
//   apiVersion: clusterproof.aiinfratools/v0
//
// A contract names the cluster (accelerator, nodes, GPUs per node), the period and the default measurement window,
// maintenance windows and exclusions, the terms (availability, throughput, bandwidth, straggler), and the credits owed
// when a term is missed. Every quantity carries its unit ({ value: 99.5, unit: percent } or "99.5 percent"); a bare
// number where a quantity belongs is an error, never a guess.
//
// This module loads and validates a contract (errors with the file's line), turns it into normalized terms in base
// units (normalize), and says each term in plain English (explain). Checking a term against evidence (the breach checks
// of AIT-38/39/40) is not here: normalize() is the seam they build on. The JSON Schema is
// schemas/clusterproof.contract.schema.json; the rules below enforce it and the ones a schema cannot say (units by
// dimension, references between terms and credits, windows that fit the period). docs: fleetops/docs/CLUSTERPROOF.md
import { createRequire } from 'node:module';
import { parseYaml } from '../../../gpu-health/src/yaml.mjs';
import { yamlLines, jsonLines, lineOf, pathText } from './locate.mjs';

const REG = createRequire(import.meta.url)('../../../inference-sizer/src/accelerators.js');

export const KIND = 'clusterproof.contract';
export const API_VERSION = 'clusterproof.aiinfratools/v0';
export const SCHEMA_ID = 'https://github.com/hardikashah-eng/AIInfraTools/schemas/clusterproof.contract.schema.json';

// ---- units --------------------------------------------------------------------------------------------------------
// each unit: its dimension and the factor to the dimension's base unit (percent → a ratio; durations → seconds;
// bandwidth → GB/s, decimal; bytes → bytes; throughput in its own unit)
const U = (dim, base, ...names) => names.map(n => [n, { dim, base, unit: names[0] }]);
export const UNITS = Object.fromEntries([
  ...U('percent', 0.01, 'percent', '%'),
  ...U('duration', 1, 's', 'sec', 'second', 'seconds'), ...U('duration', 60, 'min', 'minute', 'minutes'),
  ...U('duration', 3600, 'h', 'hour', 'hours'), ...U('duration', 86400, 'd', 'day', 'days'),
  ...U('flops', 1, 'TFLOPS'), ...U('flops', 1000, 'PFLOPS'),
  ...U('tokens', 1, 'tokens/s'), ...U('samples', 1, 'samples/s'),
  ...U('bandwidth', 1, 'GB/s'), ...U('bandwidth', 1 / 8, 'Gb/s'), ...U('bandwidth', 1.073741824, 'GiB/s'), ...U('bandwidth', 1000, 'TB/s'),
  ...U('bytes', 1, 'B'), ...U('bytes', 1e3, 'KB'), ...U('bytes', 1e6, 'MB'), ...U('bytes', 1e9, 'GB'),
  ...U('bytes', 1024, 'KiB'), ...U('bytes', 1024 ** 2, 'MiB'), ...U('bytes', 1024 ** 3, 'GiB'),
  ...U('nodes', 1, 'nodes', 'node'),
]);
const DIM_UNITS = dim => [...new Set(Object.values(UNITS).filter(u => u.dim === dim).map(u => u.unit))];
// "m" is minutes to some and metres or months to others: the error says which to write
const AMBIGUOUS = { m: 'min (minutes)', M: 'min (minutes)', mo: 'a calendar-month window', month: 'a calendar-month window', months: 'a calendar-month window' };

// ---- windows ------------------------------------------------------------------------------------------------------
// calendar windows start at UTC midnight (weeks on Monday, ISO 8601); rolling windows end at the time of the check
const CAL = { day: [1, 1], week: [7, 7], month: [28, 31], quarter: [90, 92] };
export function parseWindow(w) {
  const s = String(w ?? '');
  let m = s.match(/^calendar-(day|week|month|quarter)$/);
  if (m) return { text: s, kind: 'calendar', calendar: m[1], minDays: CAL[m[1]][0], maxDays: CAL[m[1]][1], seconds: CAL[m[1]][1] * 86400 };
  m = s.match(/^rolling-([1-9]\d{0,3})(h|d)$/);
  if (m) { const sec = +m[1] * (m[2] === 'h' ? 3600 : 86400); return { text: s, kind: 'rolling', seconds: sec, minDays: sec / 86400, maxDays: sec / 86400 }; }
  return null;
}
const WINDOW_HELP = 'calendar-day, calendar-week, calendar-month, calendar-quarter, rolling-<N>d or rolling-<N>h';

// ---- the vocabulary -----------------------------------------------------------------------------------------------
export const EXCLUSIONS = {
  'scheduled-maintenance': 'scheduled maintenance inside the maintenance windows, with the notice given',
  'tenant-caused': 'failures the tenant\'s own workload or configuration caused',
  'tenant-requested': 'drains, reboots and reimages the tenant asked for',
  'force-majeure': 'force majeure as the agreement defines it',
  'third-party-network': 'networks outside the provider\'s control (the internet, the tenant\'s own links)',
  'preview-features': 'features the provider labels preview or beta',
  other: 'other causes, as the note says',
};
const MEASURE_METHODS = ['health-check', 'job-probe', 'scheduler-state', 'api-probe'];
const STATISTICS = ['median', 'mean', 'p10', 'min'];
const PRECISIONS = { fp4: 'tfFp4', fp8: 'tfFp8', bf16: 'tfBf16', fp16: 'tfBf16' };

// what each term's breach check (AIT-38/39/40) will read, so the checks and the docs say the same thing
export const TERMS = {
  availability: { what: 'uptime per node or for the cluster over a window', evidence: ['device', 'inventory', 'log', 'incident'], followUp: 'AIT-38' },
  throughput: { what: 'delivered compute on a reference workload', evidence: ['bench', 'step'], followUp: 'AIT-39' },
  bandwidth: { what: 'interconnect and storage bandwidth on a named test', evidence: ['gpu-health accept collective', 'fabric', 'bench'], followUp: 'AIT-39' },
  straggler: { what: 'how far the slowest nodes may fall behind the median, and how many', evidence: ['step', 'device', 'gpu-health accept collective'], followUp: 'AIT-40' },
};
const TERM_FIELDS = {
  common: ['id', 'type', 'description', 'window'],
  availability: ['scope', 'target', 'minHealthyNodes', 'measuredBy'],
  throughput: ['metric', 'precision', 'per', 'target', 'workload', 'sustained', 'statistic'],
  bandwidth: ['kind', 'scope', 'target', 'messageSize', 'ranks', 'test', 'statistic'],
  straggler: ['metric', 'maxSlowdown', 'maxNodes', 'over', 'baseline', 'replaceWithin'],
};
const THROUGHPUT_METRICS = { 'dense-tflops': 'flops', 'tokens-per-second': 'tokens', 'samples-per-second': 'samples' };
const BANDWIDTH_KINDS = { 'allreduce-busbw': 'all-reduce bus bandwidth', 'alltoall-busbw': 'all-to-all bus bandwidth', 'storage-read': 'storage read throughput', 'storage-write': 'storage write throughput', 'network-per-gpu': 'scale-out network bandwidth per GPU' };
const STRAGGLER_METRICS = { 'step-time': 'training step time', 'allreduce-busbw': 'all-reduce bus bandwidth', 'dense-tflops': 'dense GEMM throughput' };
const TOP = ['kind', 'apiVersion', 'metadata', 'cluster', 'period', 'maintenance', 'exclusions', 'terms', 'credits'];

// ---- small helpers ------------------------------------------------------------------------------------------------
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
const suggest = (s, options) => {
  const best = options.map(o => [o, distance(String(s).toLowerCase(), o.toLowerCase())]).sort((x, y) => x[1] - y[1])[0];
  return best && best[1] <= Math.max(2, Math.floor(String(s).length / 3)) ? ` (did you mean "${best[0]}"?)` : '';
};
const isObj = v => v != null && typeof v === 'object' && !Array.isArray(v);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateEpoch = s => { if (!DATE.test(String(s))) return null; const t = Date.parse(s + 'T00:00:00Z'); return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? t / 1000 : null; };
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

// "99.5 percent", "400 GB/s", "8GiB" → [value, unit]; null when it is not a number and a unit
function splitQuantity(s) {
  const m = String(s).trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)\s*(\S.*)?$/i);
  return m ? [Number(m[1]), m[2] ? m[2].trim() : null] : null;
}

// ---- loading ------------------------------------------------------------------------------------------------------
// text → { doc, lines, duplicates, error }: JSON when it starts with { (or the name says .json), else YAML
export function parse(text, name = 'contract') {
  const t = String(text);
  const json = /\.json$/i.test(name) || t.trimStart().startsWith('{');
  try {
    if (json) {
      const doc = JSON.parse(t);
      return { doc, format: 'json', ...jsonLines(t) };
    }
    const doc = parseYaml(t);
    return { doc, format: 'yaml', ...yamlLines(t) };
  } catch (e) {
    // YAML errors name their line; JSON errors their position (newer Node) or line and column
    const pos = e.message.match(/position (\d+)/), ln = e.message.match(/line (\d+)/i);
    const line = ln ? +ln[1] : pos ? t.slice(0, +pos[1]).split('\n').length : null;
    return { doc: null, format: json ? 'json' : 'yaml', lines: new Map(), duplicates: [], error: { line, path: '', code: 'syntax', message: e.message.replace(/^YAML line \d+: /, '') } };
  }
}

// ---- validation ---------------------------------------------------------------------------------------------------
// text → { valid, errors, warnings, contract, normalized }; every error and warning: { line, path, code, message }
export function validate(text, name = 'contract') {
  const parsed = parse(text, name);
  const errors = [], warnings = [];
  const at = path => lineOf(parsed.lines, path);
  const err = (path, code, message) => errors.push({ line: at(path), path: pathText(path), code, message });
  const warn = (path, code, message) => warnings.push({ line: at(path), path: pathText(path), code, message });
  if (parsed.error) return finish({ errors: [parsed.error], warnings, contract: null });
  const c = parsed.doc;
  for (const d of parsed.duplicates) errors.push({ line: d.line, path: d.path, code: 'duplicate-key', message: `"${d.path.split('.').pop()}" is written twice in the same map (first on line ${d.first}); a parser keeps only one of them` });
  if (!isObj(c)) { err([], 'not-a-contract', `a contract is a map with kind: ${KIND}`); return finish({ errors, warnings, contract: null }); }

  // quantities: { value, unit } or "value unit"; returns { value, unit, base, dim } or null after reporting
  const quantity = (path, v, dims, { positive = false, required = true } = {}) => {
    dims = [].concat(dims);
    const allowed = dims.flatMap(DIM_UNITS);
    if (v == null) { if (required) err(path, 'missing-field', `${pathText(path)} is required (a quantity in ${allowed.join(', ')})`); return null; }
    let value, unit;
    if (typeof v === 'number') { err(path, 'missing-unit', `${v} has no unit: write "${v} ${allowed[0]}" or { value: ${v}, unit: ${allowed[0]} } (units: ${allowed.join(', ')})`); return null; }
    if (typeof v === 'string') {
      const parts = splitQuantity(v);
      if (!parts) { err(path, 'bad-quantity', `"${v}" is not a number and a unit (for example "${allowed[0] === '%' ? '99.5 percent' : `10 ${allowed[0]}`}")`); return null; }
      [value, unit] = parts;
      if (unit == null) { err(path, 'missing-unit', `"${v}" has no unit: write "${value} ${allowed[0]}" (units: ${allowed.join(', ')})`); return null; }
    } else if (isObj(v)) {
      for (const k of Object.keys(v)) if (!['value', 'unit', 'note'].includes(k)) err([...path, k], 'unknown-field', `a quantity has value, unit and an optional note, not "${k}"${suggest(k, ['value', 'unit', 'note'])}`);
      value = v.value; unit = v.unit;
      if (unit == null || unit === '') { err(path, 'missing-unit', `${pathText(path)} has no unit (units: ${allowed.join(', ')})`); return null; }
      if (typeof value !== 'number' || !Number.isFinite(value)) { err([...path, 'value'], 'bad-quantity', `value must be a number, got ${JSON.stringify(value)}`); return null; }
    } else { err(path, 'bad-quantity', `${pathText(path)} must be a quantity such as "10 ${allowed[0]}"`); return null; }
    unit = String(unit);
    const u = UNITS[unit];
    if (!u || !dims.includes(u.dim)) {
      const hint = AMBIGUOUS[unit] ? ` ("${unit}" is ambiguous: write ${AMBIGUOUS[unit]})` : suggest(unit, allowed);
      err(path, 'bad-unit', `unit "${unit}" is not one of ${allowed.join(', ')}${hint}`); return null;
    }
    if (value < 0) { err(path, 'negative', `${value} ${unit} is negative; ${pathText(path)} must be ${positive ? 'above' : 'at least'} 0`); return null; }
    if (positive && value === 0) { err(path, 'out-of-range', `${pathText(path)} must be above 0`); return null; }
    return { value, unit: u.unit, dim: u.dim, base: value * u.base };
  };
  const str = (path, v, { required = true, re, what } = {}) => {
    if (v == null || v === '') { if (required) err(path, 'missing-field', `${pathText(path)} is required${what ? ` (${what})` : ''}`); return null; }
    if (typeof v !== 'string') { err(path, 'bad-type', `${pathText(path)} must be text, got ${JSON.stringify(v)}`); return null; }
    if (re && !re.test(v)) { err(path, 'bad-value', `"${v}" is not a valid ${pathText(path)}${what ? `: ${what}` : ''}`); return null; }
    return v;
  };
  const oneOf = (path, v, options, { required = true, what = '' } = {}) => {
    if (v == null) { if (required) err(path, 'missing-field', `${pathText(path)} is required: one of ${options.join(', ')}${what}`); return null; }
    if (!options.includes(v)) { err(path, 'bad-value', `"${v}" is not one of ${options.join(', ')}${suggest(v, options)}`); return null; }
    return v;
  };
  const count = (path, v, { required = true, min = 1, what = '' } = {}) => {
    if (v == null) { if (required) err(path, 'missing-field', `${pathText(path)} is required${what}`); return null; }
    if (!Number.isInteger(v)) { err(path, 'bad-type', `${pathText(path)} must be a whole number, got ${JSON.stringify(v)}`); return null; }
    if (v < 0) { err(path, 'negative', `${v} is negative; ${pathText(path)} must be at least ${min}`); return null; }
    if (v < min) { err(path, 'out-of-range', `${pathText(path)} must be at least ${min}`); return null; }
    return v;
  };
  const known = (path, obj, fields, what) => {
    for (const k of Object.keys(obj)) if (!fields.includes(k)) err([...path, k], 'unknown-field', `"${k}" is not a field of ${what}${suggest(k, fields)}; known: ${fields.join(', ')}`);
  };
  const section = (path, v, required = true) => {
    if (v == null) { if (required) err(path, 'missing-field', `${pathText(path)} is required`); return null; }
    if (!isObj(v)) { err(path, 'bad-type', `${pathText(path)} must be a map`); return null; }
    return v;
  };
  const window = (path, v, { required = false } = {}) => {
    if (v == null) { if (required) err(path, 'missing-field', `${pathText(path)} is required: ${WINDOW_HELP}`); return null; }
    const w = parseWindow(v);
    if (!w) { err(path, 'bad-window', `"${v}" is not a measurement window: ${WINDOW_HELP}${suggest(v, ['calendar-day', 'calendar-week', 'calendar-month', 'calendar-quarter'])}`); return null; }
    return w;
  };

  // header
  known([], c, TOP, 'a contract');
  if (c.kind !== KIND) err(['kind'], c.kind == null ? 'missing-field' : 'bad-value', `kind must be ${KIND}${c.kind == null ? '' : `, got "${c.kind}"`}`);
  if (c.apiVersion !== API_VERSION) {
    const v = c.apiVersion == null ? null : String(c.apiVersion);
    err(['apiVersion'], v == null ? 'missing-field' : 'unsupported-version',
      v == null ? `apiVersion is required: ${API_VERSION}` : /^clusterproof\.aiinfratools\/v\d+/.test(v) ? `${v} is not a version this fleetops reads; it reads ${API_VERSION}` : `apiVersion must be ${API_VERSION}, got "${v}"`);
  }
  const meta = section(['metadata'], c.metadata);
  if (meta) {
    known(['metadata'], meta, ['name', 'provider', 'tenant', 'signed', 'reference', 'example', 'notes'], 'metadata');
    str(['metadata', 'name'], meta.name, { re: /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/, what: 'lower-case letters, digits and dashes, at most 63' });
    str(['metadata', 'provider'], meta.provider); str(['metadata', 'tenant'], meta.tenant);
    if (meta.signed != null && dateEpoch(meta.signed) == null) err(['metadata', 'signed'], 'bad-value', `signed must be a date YYYY-MM-DD, got ${JSON.stringify(meta.signed)}`);
    str(['metadata', 'reference'], meta.reference, { required: false }); str(['metadata', 'notes'], meta.notes, { required: false });
    if (meta.example != null && typeof meta.example !== 'boolean') err(['metadata', 'example'], 'bad-type', 'example must be true or false');
  }

  // the cluster
  const cl = section(['cluster'], c.cluster);
  let nodes = null, gpusPerNode = null, chip = null;
  if (cl) {
    known(['cluster'], cl, ['accelerator', 'nodes', 'gpusPerNode', 'sites', 'interconnect'], 'cluster');
    const acc = str(['cluster', 'accelerator'], cl.accelerator, { what: 'the chip, as inference-sizer/src/accelerators.js names it (H100, MI300X, …)' });
    if (acc) { chip = REG.match(acc); if (!chip) warn(['cluster', 'accelerator'], 'unknown-accelerator', `"${acc}" is not in the accelerator catalog (inference-sizer/src/accelerators.js), so throughput promises are not compared with a peak`); }
    nodes = count(['cluster', 'nodes'], cl.nodes, { what: ' (a whole number of nodes)' });
    gpusPerNode = count(['cluster', 'gpusPerNode'], cl.gpusPerNode, { what: ' (a whole number of GPUs on each node)' });
    if (cl.sites != null && !(Array.isArray(cl.sites) && cl.sites.every(s => typeof s === 'string'))) err(['cluster', 'sites'], 'bad-type', 'sites must be a list of names');
    str(['cluster', 'interconnect'], cl.interconnect, { required: false });
  }

  // the period
  const pe = section(['period'], c.period);
  let start = null, end = null, defWindow = null;
  if (pe) {
    known(['period'], pe, ['start', 'end', 'window', 'timezone'], 'period');
    for (const k of ['start', 'end']) {
      if (pe[k] == null) err(['period', k], 'missing-field', `period.${k} is required (a date, YYYY-MM-DD, UTC)`);
      else if (dateEpoch(pe[k]) == null) err(['period', k], 'bad-window', `period.${k} must be a date YYYY-MM-DD, got ${JSON.stringify(pe[k])}`);
    }
    start = dateEpoch(pe.start); end = dateEpoch(pe.end);
    if (start != null && end != null && end <= start) { err(['period', 'end'], 'bad-window', `the period ends (${pe.end}) on or before it starts (${pe.start})`); end = null; }
    if (pe.timezone != null && pe.timezone !== 'UTC') err(['period', 'timezone'], 'bad-window', `v0 measures every window in UTC; timezone must be UTC, got "${pe.timezone}"`);
    defWindow = window(['period', 'window'], pe.window, { required: true });
  }
  // the period is inclusive of its end date
  const periodDays = start != null && end != null ? (end - start) / 86400 + 1 : null;
  const fitsPeriod = (path, w) => { if (w && periodDays != null && w.minDays > periodDays) err(path, 'bad-window', `a ${w.text} window (${w.minDays} days or more) is longer than the ${periodDays}-day period`); };
  fitsPeriod(['period', 'window'], defWindow);

  // maintenance
  const mt = section(['maintenance'], c.maintenance, false);
  const maintenance = { notice: null, maxPerWindow: null, windows: [] };
  if (mt) {
    known(['maintenance'], mt, ['notice', 'maxPerWindow', 'windows'], 'maintenance');
    maintenance.notice = quantity(['maintenance', 'notice'], mt.notice, 'duration', { required: false });
    maintenance.maxPerWindow = quantity(['maintenance', 'maxPerWindow'], mt.maxPerWindow, 'duration', { required: false });
    if (maintenance.maxPerWindow && defWindow && maintenance.maxPerWindow.base > defWindow.minDays * 86400) err(['maintenance', 'maxPerWindow'], 'bad-window', `${maintenance.maxPerWindow.value} ${maintenance.maxPerWindow.unit} of maintenance is longer than a ${defWindow.text} window`);
    if (mt.windows != null && !Array.isArray(mt.windows)) err(['maintenance', 'windows'], 'bad-type', 'maintenance.windows must be a list');
    for (const [i, w] of (Array.isArray(mt.windows) ? mt.windows : []).entries()) {
      const p = ['maintenance', 'windows', i];
      if (!isObj(w)) { err(p, 'bad-type', 'a maintenance window is a map: name, every, day, start, duration'); continue; }
      known(p, w, ['name', 'every', 'day', 'start', 'duration'], 'a maintenance window');
      str([...p, 'name'], w.name);
      const every = oneOf([...p, 'every'], w.every, ['week', 'month', 'once']);
      const dur = quantity([...p, 'duration'], w.duration, 'duration', { positive: true });
      if (every === 'week' && w.day != null && !DAYS.includes(w.day)) err([...p, 'day'], 'bad-window', `day must be a weekday (${DAYS.join(', ')}), got ${JSON.stringify(w.day)}${suggest(w.day, DAYS)}`);
      if (every === 'month' && w.day != null && !(Number.isInteger(w.day) && w.day >= 1 && w.day <= 28)) err([...p, 'day'], 'bad-window', `day must be a day of the month from 1 to 28 (every month has it), got ${JSON.stringify(w.day)}`);
      if ((every === 'week' || every === 'month') && w.day == null) err([...p, 'day'], 'missing-field', `a window every ${every} needs day (${every === 'week' ? 'a weekday' : '1 to 28'})`);
      if (every === 'once') {
        if (w.day != null) err([...p, 'day'], 'unknown-field', 'a one-time window has no day: give start as a UTC timestamp');
        if (!(typeof w.start === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(w.start) && Number.isFinite(Date.parse(w.start)))) err([...p, 'start'], 'bad-window', `a one-time window starts at a UTC timestamp such as 2027-03-07T06:00:00Z, got ${JSON.stringify(w.start)}`);
        else if (start != null && end != null && (Date.parse(w.start) / 1000 < start || Date.parse(w.start) / 1000 >= end + 86400)) err([...p, 'start'], 'bad-window', `${w.start} is outside the period (${pe.start} to ${pe.end})`);
      } else if (every && !(typeof w.start === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(w.start))) err([...p, 'start'], 'bad-window', `start must be a UTC time of day HH:MM, got ${JSON.stringify(w.start)}`);
      const cycle = { week: 7 * 86400, month: 28 * 86400 }[every];
      if (dur && cycle && dur.base >= cycle) err([...p, 'duration'], 'bad-window', `a ${dur.value} ${dur.unit} window every ${every} would never end`);
      if (dur && maintenance.maxPerWindow && dur.base > maintenance.maxPerWindow.base) warn([...p, 'duration'], 'maintenance-over-cap', `this window (${dur.value} ${dur.unit}) is longer than maxPerWindow (${maintenance.maxPerWindow.value} ${maintenance.maxPerWindow.unit}); only maxPerWindow of it can be excluded`);
      maintenance.windows.push({ name: w.name, every, day: w.day, start: w.start, duration: dur });
    }
  }

  // exclusions
  const exclusions = [];
  if (c.exclusions != null && !Array.isArray(c.exclusions)) err(['exclusions'], 'bad-type', 'exclusions must be a list of { cause, note }');
  for (const [i, x] of (Array.isArray(c.exclusions) ? c.exclusions : []).entries()) {
    const p = ['exclusions', i];
    if (!isObj(x)) { err(p, 'bad-type', `an exclusion is a map: cause (${Object.keys(EXCLUSIONS).join(', ')}) and an optional note`); continue; }
    known(p, x, ['cause', 'note'], 'an exclusion');
    const cause = oneOf([...p, 'cause'], x.cause, Object.keys(EXCLUSIONS));
    if (cause === 'other' && !x.note) err([...p, 'note'], 'missing-field', 'an exclusion with cause other needs a note saying what it excludes');
    if (cause === 'scheduled-maintenance' && !mt) err([...p, 'cause'], 'bad-reference', 'scheduled-maintenance is excluded but the contract has no maintenance section saying when it happens');
    if (cause) { if (exclusions.some(e => e.cause === cause && cause !== 'other')) err([...p, 'cause'], 'duplicate-exclusion', `${cause} is excluded twice`); exclusions.push({ cause, note: x.note || null }); }
  }

  // terms
  const terms = [];
  if (c.terms == null) err(['terms'], 'missing-field', 'terms is required: at least one of availability, throughput, bandwidth, straggler');
  else if (!Array.isArray(c.terms) || !c.terms.length) err(['terms'], 'bad-type', 'terms must be a non-empty list');
  const seen = new Map();
  for (const [i, t] of (Array.isArray(c.terms) ? c.terms : []).entries()) {
    const p = ['terms', i];
    if (!isObj(t)) { err(p, 'bad-type', 'a term is a map with id and type'); continue; }
    const id = str([...p, 'id'], t.id, { re: /^[a-z0-9][a-z0-9-]*$/, what: 'lower-case letters, digits and dashes' });
    if (id) { if (seen.has(id)) err([...p, 'id'], 'duplicate-term', `term "${id}" is defined twice (first as terms[${seen.get(id)}]${at(['terms', seen.get(id)]) ? `, line ${at(['terms', seen.get(id)])}` : ''}); give each term its own id`); else seen.set(id, i); }
    // a term without a known type is still a term other parts can name: credits that refer to it are not also wrong
    if (t.type == null) { err([...p, 'type'], 'missing-field', `term ${id || i} has no type: one of ${Object.keys(TERMS).join(', ')}`); terms.push({ id, type: null, path: p }); continue; }
    if (!TERMS[t.type]) { err([...p, 'type'], 'unknown-term', `"${t.type}" is not a term ClusterProof ${API_VERSION.split('/')[1]} knows${suggest(t.type, Object.keys(TERMS))}; terms: ${Object.keys(TERMS).join(', ')}`); terms.push({ id, type: null, path: p }); continue; }
    known(p, t, [...TERM_FIELDS.common, ...TERM_FIELDS[t.type]], `a ${t.type} term`);
    str([...p, 'description'], t.description, { required: false });
    const w = t.window == null ? defWindow : window([...p, 'window'], t.window);
    if (t.window != null) fitsPeriod([...p, 'window'], w);
    const term = { id, type: t.type, window: w, path: p };
    if (t.type === 'availability') {
      term.scope = oneOf([...p, 'scope'], t.scope, ['node', 'cluster']);
      term.target = quantity([...p, 'target'], t.target, 'percent', { positive: true });
      if (term.target && term.target.value > 100) { err([...p, 'target'], 'out-of-range', `${term.target.value} percent is above 100`); term.target = null; }
      if (term.scope === 'cluster') {
        term.minHealthyNodes = quantity([...p, 'minHealthyNodes'], t.minHealthyNodes, ['nodes', 'percent'], { positive: true });
        const m = term.minHealthyNodes;
        if (m && m.dim === 'nodes' && nodes != null && m.value > nodes) err([...p, 'minHealthyNodes'], 'out-of-range', `${m.value} nodes is more than the cluster's ${nodes}`);
        if (m && m.dim === 'percent' && m.value > 100) err([...p, 'minHealthyNodes'], 'out-of-range', `${m.value} percent is above 100`);
        if (m && m.dim === 'nodes' && !Number.isInteger(m.value)) err([...p, 'minHealthyNodes'], 'bad-value', 'a count of nodes is a whole number');
      } else if (t.minHealthyNodes != null) err([...p, 'minHealthyNodes'], 'unknown-field', 'minHealthyNodes applies to scope: cluster only');
      const mb = section([...p, 'measuredBy'], t.measuredBy);
      if (mb) {
        known([...p, 'measuredBy'], mb, ['method', 'interval', 'downAfter', 'definition'], 'measuredBy');
        term.measuredBy = {
          method: oneOf([...p, 'measuredBy', 'method'], mb.method, MEASURE_METHODS),
          interval: quantity([...p, 'measuredBy', 'interval'], mb.interval, 'duration', { positive: true }),
          downAfter: quantity([...p, 'measuredBy', 'downAfter'], mb.downAfter, 'duration', { required: false }),
          definition: str([...p, 'measuredBy', 'definition'], mb.definition, { what: 'in words: when a node or the cluster counts as down' }),
        };
        const iv = term.measuredBy.interval;
        if (iv && w && iv.base > w.minDays * 86400 / 10) warn([...p, 'measuredBy', 'interval'], 'coarse-measurement', `one check every ${iv.value} ${iv.unit} gives fewer than 10 checks per ${w.text}; downtime between checks is invisible`);
      }
    } else if (t.type === 'throughput') {
      term.metric = oneOf([...p, 'metric'], t.metric, Object.keys(THROUGHPUT_METRICS));
      term.per = oneOf([...p, 'per'], t.per, ['gpu', 'node', 'cluster']);
      if (term.metric === 'dense-tflops') term.precision = oneOf([...p, 'precision'], t.precision, Object.keys(PRECISIONS), { what: ' (dense TFLOPS depend on it)' });
      else if (t.precision != null) term.precision = oneOf([...p, 'precision'], t.precision, Object.keys(PRECISIONS));
      term.target = quantity([...p, 'target'], t.target, term.metric ? THROUGHPUT_METRICS[term.metric] : ['flops', 'tokens', 'samples'], { positive: true });
      const wl = section([...p, 'workload'], t.workload);
      if (wl) {
        known([...p, 'workload'], wl, ['name', 'reference', 'model', 'notes'], 'workload');
        term.workload = { name: str([...p, 'workload', 'name'], wl.name), reference: str([...p, 'workload', 'reference'], wl.reference, { what: 'the command or published benchmark both sides run' }), model: str([...p, 'workload', 'model'], wl.model, { required: false }) };
      }
      term.sustained = quantity([...p, 'sustained'], t.sustained, 'duration', { positive: true });
      term.statistic = oneOf([...p, 'statistic'], t.statistic ?? 'median', STATISTICS);
      // a promise above the chip's spec-sheet peak cannot be met: say so, with the catalog's source
      if (term.metric === 'dense-tflops' && term.target && term.precision && chip && chip[PRECISIONS[term.precision]]) {
        const per = { gpu: 1, node: gpusPerNode, cluster: gpusPerNode && nodes ? gpusPerNode * nodes : null }[term.per];
        const peak = per ? chip[PRECISIONS[term.precision]] * per : null;
        if (peak && term.target.base > peak) warn([...p, 'target'], 'above-peak', `${term.target.value} ${term.target.unit} per ${term.per} is above the ${chip.id}'s dense ${term.precision.toUpperCase()} peak of ${+peak.toFixed(1)} TFLOPS per ${term.per} (${chip.source || 'inference-sizer/src/accelerators.js'})`);
        term.peak = peak ? { tflops: peak, source: chip.source || null, chip: chip.id } : null;
      }
    } else if (t.type === 'bandwidth') {
      term.kind = oneOf([...p, 'kind'], t.kind, Object.keys(BANDWIDTH_KINDS));
      term.scope = oneOf([...p, 'scope'], t.scope, ['gpu', 'node', 'cluster']);
      term.target = quantity([...p, 'target'], t.target, 'bandwidth', { positive: true });
      const collective = term.kind === 'allreduce-busbw' || term.kind === 'alltoall-busbw';
      term.messageSize = quantity([...p, 'messageSize'], t.messageSize, 'bytes', { positive: true, required: collective });
      term.ranks = count([...p, 'ranks'], t.ranks, { required: false, min: 2 });
      if (term.ranks != null && nodes != null && gpusPerNode != null && term.ranks > nodes * gpusPerNode) err([...p, 'ranks'], 'out-of-range', `${term.ranks} ranks is more than the cluster's ${nodes * gpusPerNode} GPUs`);
      term.test = str([...p, 'test'], t.test, { what: 'the command both sides run, for example nccl-tests all_reduce_perf -b 8 -e 8G -f 2 -g 8' });
      term.statistic = oneOf([...p, 'statistic'], t.statistic ?? 'median', STATISTICS);
    } else if (t.type === 'straggler') {
      term.metric = oneOf([...p, 'metric'], t.metric, Object.keys(STRAGGLER_METRICS));
      const s = quantity([...p, 'maxSlowdown'], t.maxSlowdown, 'percent', { positive: true });
      if (s && s.value >= 100) err([...p, 'maxSlowdown'], 'out-of-range', `maxSlowdown ${s.value} percent is out of range: a slowdown is 1 − node/median throughput, from above 0 up to below 100 percent (100 percent is a node that does nothing)`);
      term.maxSlowdown = s && s.value < 100 ? s : null;
      const mn = quantity([...p, 'maxNodes'], t.maxNodes, ['nodes', 'percent']);
      if (mn && mn.dim === 'percent' && mn.value > 100) err([...p, 'maxNodes'], 'out-of-range', `maxNodes ${mn.value} percent is out of range: 0 to 100 percent of the nodes`);
      else if (mn && mn.dim === 'nodes' && !Number.isInteger(mn.value)) err([...p, 'maxNodes'], 'bad-value', 'a count of nodes is a whole number');
      else if (mn && mn.dim === 'nodes' && nodes != null && mn.value >= nodes) err([...p, 'maxNodes'], 'out-of-range', `maxNodes ${mn.value} is out of range: below the cluster's ${nodes} nodes (the median needs the rest)`);
      term.maxNodes = mn;
      term.over = quantity([...p, 'over'], t.over, 'duration', { positive: true });
      term.baseline = oneOf([...p, 'baseline'], t.baseline ?? 'median', ['median']);
      term.replaceWithin = quantity([...p, 'replaceWithin'], t.replaceWithin, 'duration', { required: false, positive: true });
      if (term.over && w && term.over.base > w.minDays * 86400) err([...p, 'over'], 'bad-window', `over (${term.over.value} ${term.over.unit}) is longer than a ${w.text} window`);
    }
    if (['throughput'].includes(t.type) && term.sustained && w && term.sustained.base > w.minDays * 86400) err([...p, 'sustained'], 'bad-window', `sustained (${term.sustained.value} ${term.sustained.unit}) is longer than a ${w.text} window`);
    terms.push(term);
  }

  // credits
  const cr = section(['credits'], c.credits, false);
  const credits = { basis: null, cap: null, claimWithin: null, schedule: [] };
  if (cr) {
    known(['credits'], cr, ['basis', 'cap', 'claimWithin', 'schedule'], 'credits');
    credits.basis = oneOf(['credits', 'basis'], cr.basis, ['affected-nodes-fee', 'monthly-fee']);
    credits.cap = quantity(['credits', 'cap'], cr.cap, 'percent', { required: false });
    if (credits.cap && credits.cap.value > 100) err(['credits', 'cap'], 'out-of-range', `a cap of ${credits.cap.value} percent is above 100`);
    credits.claimWithin = quantity(['credits', 'claimWithin'], cr.claimWithin, 'duration', { required: false, positive: true });
    if (!Array.isArray(cr.schedule) || !cr.schedule.length) err(['credits', 'schedule'], cr.schedule == null ? 'missing-field' : 'bad-type', 'credits.schedule is a non-empty list of { term, below or breached, credit }');
    for (const [i, x] of (Array.isArray(cr.schedule) ? cr.schedule : []).entries()) {
      const p = ['credits', 'schedule', i];
      if (!isObj(x)) { err(p, 'bad-type', 'a credit tier is a map: term, below (or breached: true), credit'); continue; }
      known(p, x, ['term', 'below', 'breached', 'credit'], 'a credit tier');
      const ref = terms.find(t => t.id && t.id === x.term);
      if (x.term == null) err([...p, 'term'], 'missing-field', 'term is required: the id of the term this tier pays for');
      else if (!ref) err([...p, 'term'], 'bad-reference', `no term has id "${x.term}"${suggest(x.term, terms.map(t => t.id).filter(Boolean))}`);
      const credit = quantity([...p, 'credit'], x.credit, 'percent', { positive: true });
      if (credit && credit.value > 100) err([...p, 'credit'], 'out-of-range', `a credit of ${credit.value} percent is above 100`);
      let below = null;
      if (x.below != null && x.breached != null) err(p, 'bad-value', 'a tier has below or breached, not both');
      else if (x.breached != null) { if (x.breached !== true) err([...p, 'breached'], 'bad-value', 'breached must be true (any breach of the term)'); }
      else if (ref && ref.type === 'straggler') { if (x.below != null) err([...p, 'below'], 'bad-value', 'a straggler term is met or breached: use breached: true'); }
      else if (x.below == null) err(p, 'missing-field', 'a tier needs below (the measured value under which it pays) or breached: true');
      else if (ref && ref.target) {
        below = quantity([...p, 'below'], x.below, ref.target.dim);
        if (below && below.base > ref.target.base) err([...p, 'below'], 'bad-value', `below ${below.value} ${below.unit} is above the term's own target (${ref.target.value} ${ref.target.unit}): the term is met there`);
      }
      credits.schedule.push({ term: x.term, below, breached: x.breached === true, credit, path: p });
    }
    // deeper misses pay at least as much
    for (const id of new Set(credits.schedule.map(s => s.term))) {
      const tiers = credits.schedule.filter(s => s.term === id && s.below && s.credit).sort((a, b) => b.below.base - a.below.base);
      for (let k = 1; k < tiers.length; k++) {
        if (tiers[k].below.base === tiers[k - 1].below.base) err([...tiers[k].path, 'below'], 'duplicate-term', `two tiers for ${id} start below ${tiers[k].below.value} ${tiers[k].below.unit}`);
        else if (tiers[k].credit.base < tiers[k - 1].credit.base) err([...tiers[k].path, 'credit'], 'bad-value', `a deeper miss (below ${tiers[k].below.value} ${tiers[k].below.unit}) pays less (${tiers[k].credit.value} percent) than a shallower one (${tiers[k - 1].credit.value} percent)`);
      }
    }
  }
  for (const t of terms) if (t.id && !credits.schedule.some(s => s.term === t.id)) warn(t.path, 'no-credit', `term ${t.id} has no credit tier: missing it costs the provider nothing under this contract`);

  return finish({ errors, warnings, contract: c, parts: { start, end, periodDays, defWindow, nodes, gpusPerNode, chip, maintenance, exclusions, terms, credits } });
}

function finish({ errors, warnings, contract, parts }) {
  const order = (a, b) => (a.line ?? 1e9) - (b.line ?? 1e9) || a.path.localeCompare(b.path);
  errors.sort(order); warnings.sort(order);
  const valid = errors.length === 0;
  return { valid, errors, warnings, contract, normalized: valid && parts ? normalize(contract, parts) : null };
}

// ---- the seam for breach checks -----------------------------------------------------------------------------------
// one plain object, every threshold in base units: ratios (0-1) for percents, seconds, GB/s, bytes, TFLOPS. The breach
// checks of AIT-38/39/40 take a normalized term and the evidence records TERMS[type].evidence names
const q = x => (x ? { value: x.value, unit: x.unit, base: x.base } : null);
function normalize(c, P) {
  return {
    kind: KIND, apiVersion: API_VERSION, name: c.metadata.name, provider: c.metadata.provider, tenant: c.metadata.tenant, example: c.metadata.example === true,
    cluster: { accelerator: c.cluster.accelerator, catalogId: P.chip ? P.chip.id : null, nodes: P.nodes, gpusPerNode: P.gpusPerNode, gpus: P.nodes * P.gpusPerNode },
    period: { start: P.start, end: P.end + 86400, days: P.periodDays, window: P.defWindow.text },
    maintenance: { notice: q(P.maintenance.notice), maxPerWindow: q(P.maintenance.maxPerWindow), windows: P.maintenance.windows.map(w => ({ ...w, duration: q(w.duration) })) },
    exclusions: P.exclusions.map(x => x.cause),
    terms: P.terms.map(t => {
      const o = { id: t.id, type: t.type, window: t.window.text, evidence: TERMS[t.type].evidence };
      for (const k of ['scope', 'per', 'metric', 'precision', 'kind', 'statistic', 'baseline', 'ranks', 'test']) if (t[k] != null) o[k] = t[k];
      for (const k of ['target', 'minHealthyNodes', 'sustained', 'messageSize', 'maxSlowdown', 'maxNodes', 'over', 'replaceWithin']) if (t[k]) o[k] = q(t[k]);
      if (t.measuredBy) o.measuredBy = { method: t.measuredBy.method, interval: q(t.measuredBy.interval), downAfter: q(t.measuredBy.downAfter), definition: t.measuredBy.definition };
      if (t.workload) o.workload = t.workload;
      if (t.peak) o.peak = t.peak;
      o.credits = P.credits.schedule.filter(s => s.term === t.id).map(s => ({ below: q(s.below), breached: s.breached, credit: q(s.credit) }));
      return o;
    }),
    credits: { basis: P.credits.basis, cap: q(P.credits.cap), claimWithin: q(P.credits.claimWithin) },
  };
}

// ---- plain English ------------------------------------------------------------------------------------------------
const num = v => (Number.isInteger(v) ? v.toLocaleString('en-US') : String(+v.toFixed(3)));
const qt = x => (x.unit === 'percent' ? `${num(x.value)}%` : `${num(x.value)} ${x.unit}`);
export function duration(sec) {
  if (sec < 60) return `${+sec.toFixed(1)} s`;
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.round((sec % 3600) / 60);
  return [d && `${d} d`, h && `${h} h`, m && `${m} min`].filter(Boolean).join(' ') || '0 min';
}
// rolling-30d → "30-day", rolling-12h → "12-hour"
const rollLen = w => w.text.slice(8, -1) + (w.text.endsWith('d') ? '-day' : '-hour');
const windowText = w => (w.kind === 'calendar' ? `every calendar ${w.calendar} (UTC)` : `over every rolling ${rollLen(w)} window`);
const perWindow = w => (w.kind === 'calendar' ? `per calendar ${w.calendar}` : `per rolling ${rollLen(w)} window`);
const METHOD = { 'health-check': 'the provider\'s health check', 'job-probe': 'a probe job', 'scheduler-state': 'the scheduler\'s node state', 'api-probe': 'a probe of the tenant\'s endpoint' };
const STAT = { median: 'the median', mean: 'the mean', p10: 'the 10th percentile', min: 'the lowest' };
const SCOPE = { gpu: 'each GPU', node: 'each node', cluster: 'the cluster' };

// the time a target lets go per window: "3 h 36 min per calendar month (30 days)"
function allowance(target, w) {
  const miss = 1 - target.base;
  if (w.kind === 'rolling') return `${duration(miss * w.seconds)} in any rolling ${rollLen(w)} window`;
  const lo = duration(miss * w.minDays * 86400), hi = duration(miss * w.maxDays * 86400);
  return lo === hi ? `${lo} per calendar ${w.calendar}` : `${lo} to ${hi} per calendar ${w.calendar} (${w.minDays} to ${w.maxDays} days)`;
}

function creditText(n, credits) {
  const tiers = n.credits.slice().sort((a, b) => (b.below ? b.below.base : -1) - (a.below ? a.below.base : -1));
  if (!tiers.length) return 'Credits: none; missing this term costs the provider nothing under this contract.';
  const basis = credits.basis === 'affected-nodes-fee' ? 'the affected nodes\' fee for that window' : 'the monthly fee';
  return 'Credits: ' + tiers.map(t => `${t.breached ? 'any breach' : `below ${qt(t.below)}`} → ${qt(t.credit)} of ${basis}`).join('; ') + '.';
}

// a validated contract → { summary: [lines], terms: [{ id, type, lines }], maintenance: [lines], credits: [lines] }
export function explain(v) {
  const n = v.normalized, c = v.contract;
  if (!n) throw new Error('explain needs a valid contract');
  // a share of the nodes rounds a fraction of a node toward the promise: at least → up, at most → down. A share that is a
  // whole number of nodes stays that number: the 1e-9 absorbs floating-point error (57% of 100 is 57.00000000000001)
  // in the direction that keeps it, so 90% of 10 nodes is 9, not 10
  const shareOf = (x, atLeast) => { const v = x.value * n.cluster.nodes / 100; return atLeast ? Math.ceil(v - 1e-9) : Math.floor(v + 1e-9); };
  const nodesOf = (x, atLeast) => (x.unit === 'percent' ? `${qt(x)} of the ${num(n.cluster.nodes)} nodes (${num(shareOf(x, atLeast))})` : `${num(x.value)} of the ${num(n.cluster.nodes)} nodes (${num(Math.round(x.value / n.cluster.nodes * 1000) / 10)}%)`);
  const excluded = n.exclusions.length ? n.exclusions : [];
  const summary = [
    `${n.name} (${API_VERSION})${n.example ? ': an EXAMPLE contract, not a real offer' : ''}`,
    `${c.metadata.provider} promises ${c.metadata.tenant} ${num(n.cluster.nodes)} nodes × ${n.cluster.gpusPerNode} ${n.cluster.accelerator} (${num(n.cluster.gpus)} GPUs)` +
      `${c.cluster.interconnect ? ` on ${c.cluster.interconnect}` : ''}${c.cluster.sites && c.cluster.sites.length ? ` at ${c.cluster.sites.join(', ')}` : ''}, from ${c.period.start} to ${c.period.end} (${n.period.days} days, UTC).`,
    `Terms are measured ${windowText(parseWindow(n.period.window))} unless a term says otherwise. ${n.terms.length} term(s): ${n.terms.map(t => `${t.id} (${t.type})`).join(', ')}.`,
  ];
  if (c.metadata.reference) summary.push(`Reference: ${c.metadata.reference}.`);
  const terms = n.terms.map(t => {
    const w = parseWindow(t.window), L = [];
    if (t.type === 'availability') {
      if (t.scope === 'node') L.push(`Each node is up at least ${qt(t.target)} of the time, ${windowText(w)}: each node may be down at most ${allowance(t.target, w)}.`);
      else L.push(`At least ${nodesOf(t.minHealthyNodes, true)} are healthy at the same time for ${qt(t.target)} of the time, ${windowText(w)}: the cluster may run short of that for at most ${allowance(t.target, w)}.`);
      const m = t.measuredBy;
      const def = m.definition.trim().replace(/\.$/, '');
      L.push(`Measured by ${METHOD[m.method]} every ${qt(m.interval)}${m.downAfter ? `; down once it has failed for ${qt(m.downAfter)}` : ''}. Down means: ${def[0].toLowerCase() + def.slice(1)}.`);
    } else if (t.type === 'throughput') {
      const what = t.metric === 'dense-tflops' ? `${qt(t.target)} of dense ${t.precision.toUpperCase()} compute` : `${qt(t.target)}${t.precision ? ` (${t.precision.toUpperCase()})` : ''}`;
      L.push(`${SCOPE[t.per][0].toUpperCase() + SCOPE[t.per].slice(1)} sustains at least ${what} for ${qt(t.sustained)} on ${t.workload.name}${t.workload.model ? ` (${t.workload.model})` : ''}, judged by ${STAT[t.statistic]}${t.per === 'gpu' ? ' across GPUs' : t.per === 'node' ? ' across nodes' : ''}.`);
      L.push(`Workload: ${t.workload.reference}.`);
      if (t.peak) L.push(`The ${t.peak.chip}'s catalog peak is ${num(+t.peak.tflops.toFixed(1))} TFLOPS dense ${t.precision.toUpperCase()} per ${t.per === 'gpu' ? 'GPU' : t.per}${t.peak.source ? ` (${t.peak.source})` : ''}, so this promises ${Math.round(t.target.base / t.peak.tflops * 100)}% of peak.`);
    } else if (t.type === 'bandwidth') {
      const where = t.scope === 'node' ? `across the ${n.cluster.gpusPerNode} GPUs of each node` : t.scope === 'gpu' ? 'for each GPU' : `across ${t.ranks ? `${num(t.ranks)} GPUs` : `all ${num(n.cluster.gpus)} GPUs`} of the cluster`;
      L.push(`${BANDWIDTH_KINDS[t.kind][0].toUpperCase() + BANDWIDTH_KINDS[t.kind].slice(1)} ${where} is at least ${qt(t.target)}${t.messageSize ? ` at ${qt(t.messageSize)} messages` : ''}, judged by ${STAT[t.statistic]}, ${windowText(w)}.`);
      L.push(`Test: ${t.test}.`);
    } else {
      L.push(`At most ${nodesOf(t.maxNodes, false)} may run more than ${qt(t.maxSlowdown)} slower than the ${t.baseline} node on ${STRAGGLER_METRICS[t.metric]} for longer than ${qt(t.over)}, ${windowText(w)}.`);
      L.push(`Slowdown is 1 − node/median throughput (for step time, 1 − median/node time).${t.replaceWithin ? ` A straggler beyond that is replaced within ${qt(t.replaceWithin)}.` : ''}`);
    }
    if (t.type === 'availability' && excluded.length) L.push(`Not counted as down: ${excluded.map(x => EXCLUSIONS[x]).join('; ')}.`);
    L.push(creditText(t, n.credits));
    return { id: t.id, type: t.type, lines: L };
  });
  const mt = [];
  const M = n.maintenance;
  if (M.windows.length || M.notice || M.maxPerWindow) {
    for (const w of M.windows) mt.push(`${w.name}: ${w.every === 'once' ? `once, at ${w.start}` : w.every === 'week' ? `every ${w.day[0].toUpperCase() + w.day.slice(1)} at ${w.start} UTC` : `on day ${w.day} of every month at ${w.start} UTC`}, for ${qt(w.duration)}.`);
    if (M.notice) mt.push(`Notice: at least ${qt(M.notice)} before each window.`);
    if (M.maxPerWindow) mt.push(`At most ${qt(M.maxPerWindow)} of maintenance ${perWindow(parseWindow(n.period.window))}.`);
  } else mt.push('No maintenance windows: any planned downtime counts as downtime.');
  const cr = [];
  if (n.credits.basis) cr.push(`Credits are a share of ${n.credits.basis === 'affected-nodes-fee' ? 'the affected nodes\' fee for the window' : 'the monthly fee'}${n.credits.cap ? `, at most ${qt(n.credits.cap)} in total per window` : ''}${n.credits.claimWithin ? `; the tenant claims them within ${qt(n.credits.claimWithin)}` : ''}.`);
  else cr.push('No credits section: no term pays a credit when missed.');
  return { name: n.name, summary, terms, maintenance: mt, credits: cr };
}

export function explainText(e) {
  return [...e.summary, '', ...e.terms.flatMap(t => [`${t.id} (${t.type})`, ...t.lines.map(l => '  ' + l), '']), 'Maintenance', ...e.maintenance.map(l => '  ' + l), '', 'Credits', ...e.credits.map(l => '  ' + l)].join('\n');
}
