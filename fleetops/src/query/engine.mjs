// Runs a query tree over a fleetops store, read-only, on either backend (it only calls store.scan, with the time window
// pushed down). Aggregation happens here, in process, over what the scan returns.
//
// Rules the engine keeps so an answer is never quietly wrong:
//   - Unknown is not zero. A comparison with a missing value is unknown (three-valued AND/OR/NOT), and WHERE keeps only
//     rows where the condition is true; aggregates skip missing values and say how many they skipped.
//   - Percentiles are exact, over raw values (linear interpolation between closest ranks). A field the catalog marks as
//     already a percentile (ttftP99) can't be averaged or percentiled again; a cumulative counter can't be summed.
//   - Budgets: rows scanned, rows returned and a deadline. Running out is an error, never a partial aggregate.
//   - The query clock: --at, or the latest record of the dataset (an offline store is history, not now). SINCE counts
//     back from it; the result says which it was.
//   - DEGRADATIONS and DRIVERS (analyze.mjs) run on records, per series in time order, before any SUMMARIZE or SELECT
//     and never after a FOLLOW that fans out (a window repeated per GPU would weigh that window several times). The
//     method goes in the result's notes; a DRIVERS verdict is correlation, and the notes say so.
import { QueryError, checkTree, format, CMP } from './parse.mjs';
import * as Catalog from './catalog.mjs';
import * as Follow from './follow.mjs';
import * as Analyze from './analyze.mjs';
import { normalizeScope, filterScope } from './scope.mjs';

export const DEFAULTS = { maxScan: 2_000_000, maxRows: 1000, deadlineMs: 10_000 };
export const HARD = { maxRows: 10_000 };
const DEFAULT_SINCE = 86400;

export class BudgetError extends QueryError {}

// ---- values --------------------------------------------------------------------------------------------------------
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const numLike = v => (isNum(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v) ? +v : null);
const missing = v => v === null || v === undefined;
function compare(op, a, b) {
  if (missing(a) || missing(b)) return null;
  let x = a, y = b;
  if (typeof a !== typeof b) { const na = numLike(a), nb = numLike(b); if (na === null || nb === null) return op === '!=' ? true : op === '=' ? false : null; x = na; y = nb; }
  if (typeof x === 'object') { x = JSON.stringify(x); y = JSON.stringify(y); }
  switch (op) {
    case '=': return x === y;
    case '!=': return x !== y;
    case '<': return x < y;
    case '<=': return x <= y;
    case '>': return x > y;
    default: return x >= y;
  }
}
const not3 = v => (v === null ? null : !v);
const and3 = (a, b) => (a === false || b === false ? false : a === null || b === null ? null : true);
const or3 = (a, b) => (a === true || b === true ? true : a === null || b === null ? null : false);
const truth = v => (v === null || v === undefined ? null : !!v);

// a path through own properties only: prototype names never resolve
function walk(obj, segs, from = 0) {
  let o = obj;
  for (let i = from; i < segs.length; i++) {
    if (o === null || typeof o !== 'object' || Array.isArray(o) || !Object.hasOwn(o, segs[i])) return undefined;
    o = o[segs[i]];
  }
  return o;
}

// ---- rows ----------------------------------------------------------------------------------------------------------
// Before SUMMARIZE or SELECT a row is { rec, alias: { name: object }, ext: { name: value } }; after, it is flat.
function resolver(ctx) {
  return (row, path) => {
    const segs = path.split('.');
    if (row.flat) {
      if (Object.hasOwn(row.flat, path)) return row.flat[path];
      if (Object.hasOwn(row.flat, segs[0])) return walk(row.flat, segs);
      const last = segs[segs.length - 1], hits = Object.keys(row.flat).filter(k => k === last || k.endsWith('.' + last));
      return hits.length === 1 && segs.length > 1 ? row.flat[hits[0]] : undefined;
    }
    if (Object.hasOwn(row.ext, segs[0])) return walk(row.ext, segs);
    if (Object.hasOwn(row.alias, segs[0]) && segs.length > 1) return walk(row.alias[segs[0]], segs, 1);
    if (segs[0] === ctx.rootAlias && segs.length > 1) return walk(row.rec, segs, 1);
    return walk(row.rec, segs);
  };
}

function evaluator(ctx) {
  const get = resolver(ctx);
  const ev = (e, row) => {
    if (Object.hasOwn(e, 'lit')) return e.lit;
    if (Object.hasOwn(e, 'field')) { const v = get(row, e.field); return v === undefined ? null : v; }
    if (Object.hasOwn(e, 'fn')) {
      const [a, b] = e.args.map(x => ev(x, row));
      if (e.fn === 'safe_ratio') { const n = numLike(a), d = numLike(b); return n === null || d === null || d === 0 ? null : n / d; }
      if (e.fn === 'bin') { const t = numLike(a), d = numLike(b); return t === null || d === null || d <= 0 ? null : Math.floor(t / d) * d; }
      if (e.fn === 'contains') return missing(a) || missing(b) ? null : String(a).includes(String(b));
    }
    const op = e.op, A = e.args;
    if (op === 'and') return and3(truth(ev(A[0], row)), truth(ev(A[1], row)));
    if (op === 'or') return or3(truth(ev(A[0], row)), truth(ev(A[1], row)));
    if (op === 'not') return not3(truth(ev(A[0], row)));
    if (op === 'isnull') return missing(ev(A[0], row));
    if (op === 'notnull') return !missing(ev(A[0], row));
    if (op === 'neg') { const v = numLike(ev(A[0], row)); return v === null ? null : -v; }
    if (op === 'in') { const v = ev(A[0], row); if (missing(v)) return null; let r = false; for (let i = 1; i < A.length; i++) { const c = compare('=', v, A[i].lit); if (c) return true; if (c === null) r = null; } return r; }
    const a = ev(A[0], row), b = ev(A[1], row);
    if (CMP.has(op)) return compare(op, a, b);
    const x = numLike(a), y = numLike(b);
    if (x === null || y === null) return null;
    if (op === '+') return x + y;
    if (op === '-') return x - y;
    if (op === '*') return x * y;
    if (y === 0) { ctx.divZero++; return null; }
    return x / y;
  };
  return ev;
}

// ---- aggregates ----------------------------------------------------------------------------------------------------
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const h = (sorted.length - 1) * p, lo = Math.floor(h), hi = Math.ceil(h);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo);
}
const keyOf = v => (v === null || v === undefined ? '\u0000null' : typeof v === 'object' ? 'o' + JSON.stringify(v) : typeof v + ':' + String(v));
function aggState(fn) { return { fn, n: 0, skipped: 0, sum: 0, min: null, max: null, vals: fn.startsWith('p') ? [] : null, set: fn === 'count_distinct' ? new Set() : null }; }
function aggAdd(s, v, hasArg) {
  if (s.fn === 'count') { if (!hasArg || !missing(v)) s.n++; else s.skipped++; return; }
  if (missing(v)) { s.skipped++; return; }
  if (s.fn === 'count_distinct') { s.set.add(keyOf(v)); return; }
  const x = numLike(v);
  if (x === null) { s.skipped++; return; }
  s.n++; s.sum += x;
  if (s.min === null || x < s.min) s.min = x;
  if (s.max === null || x > s.max) s.max = x;
  if (s.vals) s.vals.push(x);
}
function aggOut(s) {
  switch (s.fn) {
    case 'count': return s.n;
    case 'count_distinct': return s.set.size;
    case 'sum': return s.n ? s.sum : null;
    case 'avg': return s.n ? s.sum / s.n : null;
    case 'min': return s.min;
    case 'max': return s.max;
    default: return percentile(s.vals.sort((a, b) => a - b), { p50: 0.5, p95: 0.95, p99: 0.99 }[s.fn]);
  }
}

// ---- planning ------------------------------------------------------------------------------------------------------
// What dataset a path's field belongs to (for the percentile, counter and grain checks): the root, a FOLLOW alias, or
// nothing (an EXTEND name or a flat column).
function originOf(plan, path, phase) {
  if (phase.flat) return null;
  const segs = path.split('.');
  if (phase.ext.has(segs[0])) return null;
  if (phase.aliases.has(segs[0]) && segs.length > 1) { const a = phase.aliases.get(segs[0]); return { dataset: a.dataset, field: segs[1], alias: segs[0], fanoutBefore: a.fanoutBefore }; }
  if (segs[0] === plan.rootAlias && segs.length > 1) return { dataset: plan.dataset, field: segs[1], alias: plan.rootAlias, root: true };
  return { dataset: plan.dataset, field: segs[0], alias: plan.rootAlias, root: true };
}

export function plan(tree0, { at, scope: inputScope } = {}) {
  const tree = checkTree(structuredClone(tree0));
  const scope = normalizeScope(inputScope);
  if (scope && scope.from != null) { tree.stages = tree.stages.filter(s => s.since === undefined && !s.between); tree.stages.unshift({ between: [scope.from, scope.to] }); }
  if (!Catalog.isDataset(tree.from)) throw new QueryError(`no dataset "${tree.from}": one of ${Catalog.catalog().datasets.map(d => d.name).join(', ')}`, { path: '$.from' });
  const p = { tree, dataset: tree.from, rootAlias: tree.as || tree.from, window: null, stages: [], warnings: [] };
  const phase = { flat: false, ext: new Set(), aliases: new Map(), fanout: null, cols: null };
  for (const [i, s] of tree.stages.entries()) {
    const at_ = `$.stages[${i}]`;
    if (s.since !== undefined) { p.window = { since: s.since }; continue; }
    if (s.between) { p.window = { from: s.between[0], to: s.between[1] }; continue; }
    if (s.follow !== undefined) {
      if (phase.flat) throw new QueryError('FOLLOW comes before SUMMARIZE and SELECT', { path: at_ });
      const rel = Follow.relation(s.follow);
      if (!rel) throw new QueryError(`no relation "${s.follow}": one of ${Object.keys(Catalog.RELATIONS).join(', ')}`, { path: `${at_}.follow` });
      if (s.as === p.rootAlias || phase.aliases.has(s.as) || phase.ext.has(s.as)) throw new QueryError(`the alias "${s.as}" is already in use`, { path: `${at_}.as` });
      phase.aliases.set(s.as, { dataset: rel.to, fanoutBefore: !!phase.fanout });
      if (rel.fanout) phase.fanout = phase.fanout || s.follow;
      p.stages.push({ kind: 'follow', relation: s.follow, as: s.as });
      continue;
    }
    if (s.where) { p.stages.push({ kind: 'where', expr: s.where }); continue; }
    if (s.extend) {
      for (const x of s.extend) {
        if (!phase.flat && (x.name === p.rootAlias || phase.aliases.has(x.name))) throw new QueryError(`"${x.name}" is an alias; pick another name`, { path: at_ });
        if (phase.flat) phase.cols.add(x.name); else phase.ext.add(x.name);
      }
      p.stages.push({ kind: 'extend', list: s.extend });
      continue;
    }
    if (s.summarize) {
      const z = s.summarize;
      for (const a of z.aggs) {
        if (!a.arg || !Object.hasOwn(a.arg, 'field')) continue;
        const o = originOf(p, a.arg.field, phase);
        const m = o && Catalog.fieldMeta(o.dataset, o.field);
        if (m && m.percentile && (a.fn === 'avg' || a.fn.startsWith('p') || a.fn === 'sum')) {
          throw new QueryError(`${a.fn}(${a.arg.field}): ${o.field} is already a percentile over a window, so ${a.fn} of it is not a percentile of requests. Use max() or min() of it, or query raw request records (FROM request) for a true percentile`, { path: at_ });
        }
        if (m && m.counter && (a.fn === 'sum' || a.fn === 'avg')) {
          throw new QueryError(`${a.fn}(${a.arg.field}): ${o.field} is a cumulative counter (a running total), so adding samples counts the same errors many times. Take its growth per series instead: SUMMARIZE hi = max(${o.field}), lo = min(${o.field}) BY <series> | EXTEND grew = hi - lo`, { path: at_ });
        }
        if (phase.fanout && o && (o.root || o.fanoutBefore) && ['sum', 'avg', 'p50', 'p95', 'p99'].includes(a.fn)) {
          throw new QueryError(`${a.fn}(${a.arg.field}) after FOLLOW ${phase.fanout}: each ${p.dataset} row now appears once per followed row, so ${a.fn} of its fields would count it that many times. Count the rows instead (count_distinct of the row's id, e.g. count_distinct(${p.rootAlias}.${Catalog.dataset(p.dataset).keys[0]})), or ${a.fn} before the FOLLOW`, { path: at_ });
        }
      }
      phase.flat = true; phase.cols = new Set([...z.by.map(b => b.name), ...z.aggs.map(a => a.name)]);
      p.stages.push({ kind: 'summarize', aggs: z.aggs, by: z.by });
      continue;
    }
    if (s.degradations || s.drivers) {
      const kind = s.degradations ? 'degradations' : 'drivers', z = s[kind], NAME = kind.toUpperCase();
      if (phase.flat) throw new QueryError(`${NAME} reads records in time order: put it before SUMMARIZE and SELECT`, { path: at_ });
      if (phase.fanout) throw new QueryError(`${NAME} after FOLLOW ${phase.fanout}: each ${p.dataset} row now appears once per followed row, so one window would count several times. Put ${NAME} before the FOLLOW`, { path: at_ });
      for (const f of [z.metric, ...(z.from || [])]) {
        const o = originOf(p, f, phase), m = o && Catalog.fieldMeta(o.dataset, o.field);
        if (m && m.type !== 'number') throw new QueryError(`${NAME} ${f}: ${o.field} is ${m.type === 'time' ? 'a time' : `a ${m.type}`}, not a number`, { path: at_ });
        if (m && m.counter) throw new QueryError(`${NAME} ${f}: ${o.field} is a cumulative counter (a running total that only grows), so its level is not a series to compare. Use a field per window instead`, { path: at_ });
      }
      const st = { kind, metric: z.metric, by: z.by || null, threshold: z.threshold ?? Analyze.DEFAULT_K };
      if (kind === 'drivers') st.from = z.from;
      phase.flat = true;
      phase.cols = new Set(kind === 'degradations' ? [...(z.by ? [z.by] : []), 'start', 'end', 'windows', 'peak', 'peakAt', 'baseline', 'peakRatio']
        : [...(z.by ? [z.by] : []), 'driver', 'n', 'coverage', 'rho', 'meanDegraded', 'meanBaseline', 'lift', 'constant', 'verdict', 'reason', 'degradedWindows']);
      p.stages.push(st);
      continue;
    }
    if (s.select) { phase.flat = true; phase.cols = new Set(s.select); p.stages.push({ kind: 'select', fields: s.select }); continue; }
    if (s.sort) { p.stages.push({ kind: 'sort', keys: s.sort }); continue; }
    if (s.limit) { p.stages.push({ kind: 'limit', n: s.limit }); continue; }
  }
  if (!p.window) { p.window = { since: DEFAULT_SINCE }; p.warnings.push('no SINCE or BETWEEN: the last 24 h before the query clock'); }
  p.fanout = phase.fanout;
  p.at = scope && scope.to != null ? scope.to : at;
  p.scope = scope;
  return p;
}

// What a query would do, without scanning anything.
export function explain(tree, opts = {}) {
  const p = plan(tree, opts);
  return { query: p.tree, text: format(p.tree), dataset: p.dataset, grain: Catalog.dataset(p.dataset).grain, window: p.window,
    clock: p.at != null ? { at: p.at, from: p.scope && p.scope.to != null ? 'selected range' : '--at' } : { from: `the latest ${p.dataset} record in the store, at run time` },
    pushdown: 'time window (store.scan from/to)', stages: p.stages.map(s => s.kind), fanout: p.fanout || null, warnings: p.warnings,
    budgets: budgetsOf(opts), ...(p.scope ? { scope: p.scope } : {}) };
}

// The caller can lower a budget, never raise it.
function budgetsOf(o = {}) {
  const lower = (k, cap) => {
    const v = o[k];
    if (v === undefined || v === null) return Math.min(DEFAULTS[k], cap);
    if (!isNum(+v) || +v <= 0) throw new QueryError(`${k} must be a positive number`);
    return Math.min(+v, cap);
  };
  return { maxScan: lower('maxScan', DEFAULTS.maxScan), maxRows: lower('maxRows', HARD.maxRows), deadlineMs: lower('deadlineMs', DEFAULTS.deadlineMs) };
}

// ---- execution -----------------------------------------------------------------------------------------------------
export function run(store, tree, opts = {}) {
  const t0 = Date.now(), budgets = budgetsOf(opts);
  const p = plan(tree, opts);
  const ctx = { rootAlias: p.rootAlias, dataset: p.dataset, divZero: 0, scanned: 0, budgets, t0, warnings: [...p.warnings], notes: [] };
  ctx.tick = n => {
    ctx.scanned += n;
    if (ctx.scanned > budgets.maxScan) throw new BudgetError(`the query scanned more than ${budgets.maxScan.toLocaleString('en-US')} records: narrow the time window or filter on a key`);
    if ((ctx.scanned & 1023) === 0 && Date.now() - t0 > budgets.deadlineMs) throw new BudgetError(`the query ran past its ${budgets.deadlineMs} ms deadline: narrow the time window`);
  };
  ctx.deadline = () => { if (Date.now() - t0 > budgets.deadlineMs) throw new BudgetError(`the query ran past its ${budgets.deadlineMs} ms deadline: narrow the time window`); };
  // the clock and the window
  let clock, clockFrom;
  if (p.at != null) { clock = +p.at; clockFrom = p.scope && p.scope.to != null ? 'selected range' : '--at'; if (!isNum(clock)) throw new QueryError('at must be epoch seconds'); }
  else { clock = Catalog.latestT(store, p.dataset); clockFrom = `latest ${p.dataset} record`; }
  const result = { query: p.tree, text: format(p.tree), dataset: p.dataset, clock: clock == null ? null : { at: clock, iso: new Date(clock * 1000).toISOString(), from: clockFrom } };
  if (p.scope) result.scope = p.scope;
  let from, to, toInclusive = true;
  if (p.window.since !== undefined) { from = clock - p.window.since; to = clock; }
  else { from = p.window.from; to = p.window.to; toInclusive = false; }
  if (clock == null && p.window.since !== undefined) {
    ctx.warnings.push(`${p.dataset} is empty in this store: nothing to answer (see fleetops query schema)`);
    return finish(result, p, [], ctx, { from: null, to: null }, budgets);
  }
  // scan, with the window pushed down; BETWEEN is [from, to), SINCE is (clock - d, clock]
  let rows = [];
  const scanFrom = toInclusive ? from : from - 1e-6;
  for (const rec of store.scan(p.dataset, { from: scanFrom, to })) {
    ctx.tick(1);
    if (!toInclusive && !(rec.t < to)) continue;
    rows.push({ rec, alias: Object.create(null), ext: Object.create(null), flat: null });
  }
  rows = filterScope(store, rows, p.scope, ctx);
  ctx.sample = rows.slice(0, 500).map(r => r.rec);
  if (rows.length === 0) ctx.warnings.push(`no ${p.dataset} records in the window`);
  const ev = evaluator(ctx), get = resolver(ctx);
  for (const s of p.stages) {
    ctx.deadline();
    if (s.kind === 'where') rows = rows.filter(r => ev(s.expr, r) === true);
    else if (s.kind === 'extend') for (const r of rows) for (const x of s.list) { const v = ev(x.expr, r); if (r.flat) r.flat[x.name] = v; else r.ext[x.name] = v; }
    else if (s.kind === 'follow') rows = Follow.apply(store, rows, s, ctx);
    else if (s.kind === 'summarize') rows = summarize(rows, s, ev, ctx);
    else if (s.kind === 'select') rows = rows.map(r => ({ flat: Object.fromEntries(s.fields.map(f => { const v = get(r, f); return [f, v === undefined ? null : v]; })) }));
    else if (s.kind === 'sort') rows = sortRows(rows, s.keys, get);
    else if (s.kind === 'limit') rows = rows.slice(0, s.n);
    else if (s.kind === 'degradations') rows = degradations(rows, s, get, ctx);
    else if (s.kind === 'drivers') rows = drivers(rows, s, get, ctx);
  }
  // fields asked for that no scanned row has
  const asked = new Set();
  const walkE = e => { if (!e || typeof e !== 'object') return; if (Object.hasOwn(e, 'field')) asked.add(e.field); for (const a of e.args || []) walkE(a); };
  for (const s of p.stages) {
    if (s.kind === 'summarize') { for (const a of s.aggs) walkE(a.arg); for (const b of s.by) walkE(b.expr); break; }
    if (s.kind === 'select') { for (const f of s.fields) asked.add(f); break; }
    if (s.kind === 'degradations' || s.kind === 'drivers') { for (const f of [s.metric, ...(s.from || []), ...(s.by ? [s.by] : [])]) asked.add(f); break; }
    if (s.expr) walkE(s.expr);
    for (const x of s.list || []) walkE(x.expr);
  }
  if (ctx.sample.length) for (const f of asked) {
    const segs = f.split('.');
    if (segs[0] === p.rootAlias || p.stages.some(s => (s.as === segs[0]) || (s.list || []).some(x => x.name === segs[0]))) continue;
    if (!ctx.sample.some(r => walk(r, segs) !== undefined)) ctx.warnings.push(`no scanned ${p.dataset} record has "${f}": it is missing here, not zero`);
  }
  return finish(result, p, rows, ctx, { from, to }, budgets);
}

function summarize(rows, s, ev, ctx) {
  const groups = new Map();
  for (const r of rows) {
    const keys = s.by.map(b => ev(b.expr, r)), k = keys.map(keyOf).join('\u0001');
    let g = groups.get(k);
    if (!g) { g = { keys, states: s.aggs.map(a => aggState(a.fn)) }; groups.set(k, g); }
    s.aggs.forEach((a, i) => aggAdd(g.states[i], a.arg ? ev(a.arg, r) : 1, !!a.arg));
  }
  if (!s.by.length && !groups.size) groups.set('', { keys: [], states: s.aggs.map(a => aggState(a.fn)) });
  const out = [];
  const skipped = s.aggs.map(() => 0);
  for (const g of groups.values()) {
    const flat = {};
    s.by.forEach((b, i) => { flat[b.name] = g.keys[i] === undefined ? null : g.keys[i]; });
    s.aggs.forEach((a, i) => { flat[a.name] = aggOut(g.states[i]); skipped[i] += g.states[i].skipped; });
    out.push({ flat });
  }
  s.aggs.forEach((a, i) => { if (skipped[i]) ctx.warnings.push(`${a.name} = ${a.fn}(…): ${skipped[i]} row(s) had no value and were skipped`); });
  return out;
}

// ---- DEGRADATIONS and DRIVERS ----------------------------------------------------------------------------------------
// one series per BY key, each in time order: [{ key, rows }]
function seriesOf(rows, by, get) {
  const groups = new Map();
  for (const r of rows) {
    const key = by ? get(r, by) : undefined, k = keyOf(key === undefined ? null : key);
    if (!groups.has(k)) groups.set(k, { key: key === undefined ? null : key, rows: [] });
    groups.get(k).rows.push(r);
  }
  for (const g of groups.values()) g.rows.sort((a, b) => a.rec.t - b.rec.t);
  return [...groups.values()];
}
const label = (by, key) => (by ? `${by} ${key === null ? '(none)' : key}: ` : '');
function degradations(rows, s, get, ctx) {
  const out = [];
  let skipped = 0, rule = null;
  for (const g of seriesOf(rows, s.by, get)) {
    const pts = [];
    for (const r of g.rows) { const v = numLike(get(r, s.metric)); if (v === null) { skipped++; continue; } const w = numLike(get(r, 'windowS')); pts.push({ t: r.rec.t, v, w }); }
    const d = Analyze.findDegradations(pts, s.threshold);
    if (!d.enough) { if (pts.length) ctx.warnings.push(`${label(s.by, g.key)}${pts.length} window(s) with ${s.metric}, fewer than ${Analyze.MIN_POINTS}: not enough to tell a degradation from noise`); continue; }
    rule = rule || d.rule;
    for (const e of d.episodes) out.push({ flat: Object.assign(s.by ? { [s.by]: g.key } : {}, { start: e.start, end: e.end, windows: e.windows, peak: e.peak, peakAt: e.peakAt, baseline: e.baseline, peakRatio: e.peakRatio }) });
  }
  if (skipped) ctx.warnings.push(`${skipped} row(s) had no ${s.metric} and were left out of the series`);
  ctx.notes.push(`DEGRADATIONS ${s.metric}: per series in time order, baseline = the median over the window, spread = MAD × 1.4826; a window is degraded when it is above baseline + ${s.threshold} × spread (when the spread is 0: above ${Analyze.RELATIVE} × the baseline). Neighbouring degraded windows are one episode; start is the beginning of its first window (t − windowS when records carry windowS), end the end of its last.`);
  return out;
}
function drivers(rows, s, get, ctx) {
  const out = [];
  for (const g of seriesOf(rows, s.by, get)) {
    const series = g.rows.map(r => ({ t: r.rec.t, v: numLike(get(r, s.metric)), d: Object.fromEntries(s.from.map(f => [f, numLike(get(r, f))])) }));
    const st = Analyze.driverStats(series, s.from, s.threshold);
    for (const d of st.drivers) out.push({ flat: Object.assign(s.by ? { [s.by]: g.key } : {}, d, { degradedWindows: st.degraded }) });
  }
  ctx.notes.push(`DRIVERS ${s.metric}: per series, rho is Spearman's rank correlation of each field with ${s.metric} over the windows that have both; lift is the field's mean in degraded windows (the DEGRADATIONS rule, k = ${s.threshold}) over its mean in the others. Verdicts: moves with it (rho ≥ 0.6, lift ≥ 1.3), moves against it (rho ≤ −0.6, lift ≤ 0.77), no relation (|rho| < 0.3, lift within 15%), weak (in between), not enough data (under ${Analyze.MIN_POINTS} windows with both, or under half the windows). Correlation, not cause: it says where to look next.`);
  return out;
}

function sortRows(rows, keys, get) {
  const idx = rows.map((r, i) => ({ r, i, k: keys.map(x => get(r, x.field)) }));
  idx.sort((a, b) => {
    for (let j = 0; j < keys.length; j++) {
      const x = a.k[j], y = b.k[j], d = keys[j].desc ? -1 : 1;
      if (missing(x) && missing(y)) continue;
      if (missing(x)) return 1;
      if (missing(y)) return -1;
      const nx = numLike(x), ny = numLike(y);
      const c = nx !== null && ny !== null ? nx - ny : String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0;
      if (c) return c * d;
    }
    return a.i - b.i;
  });
  return idx.map(x => x.r);
}

const typeOf = v => (v === null || v === undefined ? 'null' : Array.isArray(v) ? 'array' : typeof v);
function finish(result, p, rows, ctx, window, budgets) {
  if (ctx.divZero) ctx.warnings.push(`${ctx.divZero} division(s) by zero gave no value`);
  const truncated = rows.length > budgets.maxRows;
  const kept = truncated ? rows.slice(0, budgets.maxRows) : rows;
  const out = kept.map(r => {
    if (r.flat) return r.flat;
    const o = Object.assign({}, r.rec);
    for (const k of Object.keys(r.alias)) o[k] = r.alias[k];
    for (const k of Object.keys(r.ext)) o[k] = r.ext[k];
    return o;
  });
  // columns: names in order of appearance, with a type, and a unit where the catalog knows the field
  const names = [];
  for (const r of out.slice(0, 500)) for (const k of Object.keys(r)) if (!names.includes(k)) names.push(k);
  const last = [...p.stages].reverse().find(s => ['summarize', 'select', 'degradations', 'drivers'].includes(s.kind));
  const grain = last && last.kind === 'summarize' ? (last.by.length ? `one row per ${last.by.map(b => b.name).join(', ')}` : 'one row')
    : last && last.kind === 'degradations' ? `one row per degradation episode of ${last.metric}${last.by ? ` per ${last.by}` : ''}`
      : last && last.kind === 'drivers' ? `one row per field compared with ${last.metric}${last.by ? ` per ${last.by}` : ''}`
        : `${Catalog.dataset(p.dataset).grain}${p.fanout ? `, once per row FOLLOW ${p.fanout} returned` : ''}`;
  // the catalog's metadata for a column: a field of the root or a FOLLOW alias, or the field an aggregate reads
  const aliasDs = Object.fromEntries(p.stages.filter(s => s.kind === 'follow').map(s => [s.as, Catalog.RELATIONS[s.relation].to]));
  const metaOfPath = path => {
    const segs = path.split('.');
    if (segs.length > 1 && Object.hasOwn(aliasDs, segs[0])) return Catalog.fieldMeta(aliasDs[segs[0]], segs[1]);
    if (segs.length > 1 && segs[0] === p.rootAlias) return Catalog.fieldMeta(p.dataset, segs[1]);
    return Catalog.fieldMeta(p.dataset, segs[0]);
  };
  const metaOf = name => {
    if (last && last.kind === 'degradations') {
      if (['start', 'end', 'peakAt'].includes(name)) return { type: 'time' };
      if (name === 'peak' || name === 'baseline') return metaOfPath(last.metric);
      if (name === 'windows') return { unit: 'count' };
      if (name === 'peakRatio') return { unit: '× baseline' };
    }
    if (last && last.kind === 'drivers') {
      if (name === 'n' || name === 'degradedWindows') return { unit: 'count' };
      if (name === 'coverage') return { unit: 'ratio' };
      if (name === 'lift') return { unit: '× baseline' };
      if (['driver', 'rho', 'verdict', 'reason', 'constant', 'meanDegraded', 'meanBaseline'].includes(name)) return null;
    }
    if (last && last.kind === 'summarize') {
      const a = last.aggs.find(x => x.name === name);
      if (a) return a.fn === 'count' || a.fn === 'count_distinct' ? { unit: 'count' } : a.arg && a.arg.field ? metaOfPath(a.arg.field) : null;
    }
    return metaOfPath(name);
  };
  const columns = names.map(n => {
    const ts = [...new Set(out.map(r => typeOf(r[n])).filter(t => t !== 'null'))], m = metaOf(n);
    return Object.assign({ name: n, type: ts.length === 1 ? ts[0] : ts.length ? ts.sort().join('|') : 'null' }, m && m.type === 'time' ? { unit: 'epoch s', time: true } : m && m.unit ? { unit: m.unit } : {});
  });
  if (truncated) ctx.warnings.push(`${rows.length} rows; returned the first ${budgets.maxRows} (add SUMMARIZE, a filter or LIMIT)`);
  return Object.assign(result, {
    grain, columns, rows: out, warnings: ctx.warnings, ...(ctx.notes && ctx.notes.length ? { notes: ctx.notes } : {}), status: truncated ? 'truncated' : 'complete',
    coverage: { datasets: [p.dataset, ...p.stages.filter(s => s.kind === 'follow').map(s => Catalog.RELATIONS[s.relation].to)], from: window.from, to: window.to, scanned: ctx.scanned },
    stats: { scanned: ctx.scanned, rows: out.length, elapsedMs: Date.now() - ctx.t0 },
  });
}
