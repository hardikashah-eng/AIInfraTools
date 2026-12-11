// The query language: a pipeline of stages over one dataset, and the JSON query tree it compiles to.
//
// The tree is the interface for agents and programs (schemas/fleetops.query.tree.schema.json): it validates against a
// schema, needs no parsing, and cannot carry code. The text form is for people; parse() turns it into the same tree,
// and checkTree() validates any tree, from text or from a caller, before it runs.
//
//   FROM dataset [AS alias]
//   | SINCE 1h                                  window ending at the query clock: (clock - 1h, clock]
//   | BETWEEN "2026-12-01T00:00:00Z" AND "…"    [from, to)
//   | WHERE expr
//   | EXTEND name = expr [, …]
//   | FOLLOW relation AS alias                  holder | gpus | node | pool, at each row's own t
//   | SUMMARIZE name = agg(expr) [, …] [BY [name =] expr [, …]]
//   | SELECT path [, …]
//   | SORT path [ASC|DESC] [, …]
//   | LIMIT n
//   | DEGRADATIONS metric [BY key] [THRESHOLD k]   episodes where a series rose above its baseline (analyze.mjs)
//   | DRIVERS metric FROM f1, f2 [BY key] [THRESHOLD k]   which fields moved with it (rank correlation, lift)
//
// Expressions: literals ("text", 'text', 12, 1.5, 5m as seconds, true, false, null), paths (field, alias.field,
// field.nested), = != < <= > >=, AND OR NOT, x IN (…), x IS [NOT] NULL, + - * /, and the functions safe_ratio(n, d),
// bin(t, duration), contains(text, "part"). Aggregates: count(), count(x), count_distinct(x), sum, avg, min, max,
// p50, p95, p99. Keywords are case-insensitive; names are case-sensitive. Nothing in a query is evaluated as code:
// there is no eval, no regular expression and no file path anywhere in the language.

export class QueryError extends Error {
  constructor(message, at) { super(at && at.line ? `${message} (line ${at.line}, column ${at.col})` : at && at.path ? `${message} (at ${at.path})` : message); this.at = at || null; this.reason = message; }
}

export const AGGS = new Set(['count', 'count_distinct', 'sum', 'avg', 'min', 'max', 'p50', 'p95', 'p99']);
export const FUNCS = { safe_ratio: 2, bin: 2, contains: 2 };
export const CMP = new Set(['=', '!=', '<', '<=', '>', '>=']);
export const ARITH = new Set(['+', '-', '*', '/']);
const OPS = new Set([...CMP, ...ARITH, 'and', 'or', 'not', 'neg', 'in', 'isnull', 'notnull']);
// names that would reach an object's prototype: never a field, alias or column
export const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const EXPR_WORDS = new Set(['and', 'or', 'not', 'in', 'is', 'null', 'true', 'false']);
const UNIT = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86400 };
export const MAX_DURATION = 400 * 86400;

// ---- lexer ---------------------------------------------------------------------------------------------------------
function lex(text) {
  if (typeof text !== 'string') throw new QueryError('the query must be text');
  if (text.length > 20000) throw new QueryError('the query is longer than 20,000 characters');
  const toks = [];
  let i = 0, line = 1, col = 1;
  const adv = n => { for (let k = 0; k < n; k++) { if (text[i] === '\n') { line++; col = 1; } else col++; i++; } };
  while (i < text.length) {
    const c = text[i], at = { line, col };
    if (/\s/.test(c)) { adv(1); continue; }
    if (c === '#' || (c === '-' && text[i + 1] === '-')) { while (i < text.length && text[i] !== '\n') adv(1); continue; }
    if (c === '"' || c === "'") {
      let s = '', j = i + 1;
      for (;;) {
        if (j >= text.length || text[j] === '\n') throw new QueryError('unterminated string', at);
        if (text[j] === '\\') {
          const e = text[j + 1], m = { n: '\n', t: '\t', '\\': '\\', '"': '"', "'": "'" };
          if (!Object.hasOwn(m, e)) throw new QueryError(`unknown escape \\${e ?? ''} in a string`, at);
          s += m[e]; j += 2; continue;
        }
        if (text[j] === c) break;
        s += text[j++];
      }
      toks.push({ k: 'str', v: s, at }); adv(j + 1 - i); continue;
    }
    const num = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?(?![A-Za-z0-9_])/.exec(text.slice(i, i + 40));
    if (num) {
      if (num[2]) toks.push({ k: 'dur', v: +num[1] * UNIT[num[2]], raw: num[0], at });
      else toks.push({ k: 'num', v: +num[1], at });
      adv(num[0].length); continue;
    }
    if (c === '$') {
      const pm = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(text.slice(i, i + 200));
      if (!pm) throw new QueryError('expected a parameter name after "$"', at);
      toks.push({ k: 'param', v: pm[1], at }); adv(pm[0].length); continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i, i + 200));
    if (id) { toks.push({ k: 'id', v: id[0], at }); adv(id[0].length); continue; }
    const two = text.slice(i, i + 2);
    if (['!=', '<=', '>=', '<>'].includes(two)) { toks.push({ k: 'op', v: two === '<>' ? '!=' : two, at }); adv(2); continue; }
    if ('=<>+-*/(),.|'.includes(c)) { toks.push({ k: c === '|' ? 'pipe' : 'op', v: c, at }); adv(1); continue; }
    throw new QueryError(`unexpected character ${JSON.stringify(c)}`, at);
  }
  toks.push({ k: 'end', v: null, at: { line, col } });
  return toks;
}

// ---- parser --------------------------------------------------------------------------------------------------------
// With { params: true } (saved queries), $name stands for a value bound later by bind(): in an expression, SINCE,
// BETWEEN or LIMIT. The tree it returns is checked only after binding.
export function parse(text, { params = false } = {}) {
  const t = lex(text);
  if (!params) { const x = t.find(k => k.k === 'param'); if (x) throw new QueryError(`$${x.v}: parameters belong to saved queries (fleetops query run NAME --param ${x.v}=…)`, x.at); }
  let p = 0;
  const peek = (o = 0) => t[Math.min(p + o, t.length - 1)];
  const next = () => t[p++];
  const isKw = (tok, w) => tok.k === 'id' && tok.v.toLowerCase() === w;
  const kw = w => { const x = next(); if (!isKw(x, w)) throw new QueryError(`expected ${w.toUpperCase()}${x.k === 'end' ? ' before the end' : `, got ${JSON.stringify(x.v)}`}`, x.at); return x; };
  const op = v => { const x = next(); if (x.k !== 'op' || x.v !== v) throw new QueryError(`expected "${v}"${x.k === 'end' ? ' before the end' : `, got ${JSON.stringify(x.v)}`}`, x.at); return x; };
  const isOp = (tok, v) => tok.k === 'op' && tok.v === v;
  const name = what => {
    const x = next();
    if (x.k !== 'id') throw new QueryError(`expected ${what}${x.k === 'end' ? ' before the end' : `, got ${JSON.stringify(x.v)}`}`, x.at);
    if (RESERVED.has(x.v)) throw new QueryError(`"${x.v}" is not allowed as a name`, x.at);
    return x.v;
  };
  const path = () => {
    const at = peek().at;
    const segs = [name('a field name')];
    while (isOp(peek(), '.')) { next(); segs.push(name('a field name after "."')); }
    if (segs.length === 1 && EXPR_WORDS.has(segs[0].toLowerCase())) throw new QueryError(`"${segs[0]}" is a keyword, not a field`, at);
    return segs.join('.');
  };

  // expressions, lowest precedence first
  const expr = () => orE();
  function orE() { let l = andE(); while (isKw(peek(), 'or')) { next(); l = { op: 'or', args: [l, andE()] }; } return l; }
  function andE() { let l = notE(); while (isKw(peek(), 'and')) { next(); l = { op: 'and', args: [l, notE()] }; } return l; }
  function notE() { if (isKw(peek(), 'not')) { next(); return { op: 'not', args: [notE()] }; } return cmpE(); }
  function cmpE() {
    const l = addE(), x = peek();
    if (x.k === 'op' && CMP.has(x.v)) { next(); return { op: x.v, args: [l, addE()] }; }
    if (isKw(x, 'is')) {
      next();
      const neg = isKw(peek(), 'not') ? (next(), true) : false;
      kw('null');
      return { op: neg ? 'notnull' : 'isnull', args: [l] };
    }
    if (isKw(x, 'in') || (isKw(x, 'not') && isKw(peek(1), 'in'))) {
      const neg = isKw(x, 'not'); if (neg) next(); next();
      op('(');
      const list = [];
      if (!isOp(peek(), ')')) for (;;) { list.push(literal()); if (isOp(peek(), ',')) { next(); continue; } break; }
      op(')');
      if (!list.length) throw new QueryError('IN needs at least one value', x.at);
      if (list.length > 1000) throw new QueryError('IN takes at most 1000 values', x.at);
      const e = { op: 'in', args: [l, ...list] };
      return neg ? { op: 'not', args: [e] } : e;
    }
    return l;
  }
  function addE() { let l = mulE(); while (peek().k === 'op' && (peek().v === '+' || peek().v === '-')) { const o = next().v; l = { op: o, args: [l, mulE()] }; } return l; }
  function mulE() { let l = unE(); while (peek().k === 'op' && (peek().v === '*' || peek().v === '/')) { const o = next().v; l = { op: o, args: [l, unE()] }; } return l; }
  function unE() { if (isOp(peek(), '-')) { next(); const e = unE(); return e.lit !== undefined && typeof e.lit === 'number' ? { lit: -e.lit } : { op: 'neg', args: [e] }; } return primary(); }
  function literal() {
    const x = peek();
    if (x.k === 'str' || x.k === 'num' || x.k === 'dur') { next(); return { lit: x.v }; }
    if (x.k === 'param') { next(); return { param: x.v }; }
    if (isOp(x, '-') && (peek(1).k === 'num' || peek(1).k === 'dur')) { next(); return { lit: -next().v }; }
    if (isKw(x, 'true') || isKw(x, 'false')) { next(); return { lit: x.v.toLowerCase() === 'true' }; }
    if (isKw(x, 'null')) { next(); return { lit: null }; }
    throw new QueryError(`expected a value${x.k === 'end' ? ' before the end' : `, got ${JSON.stringify(x.v)}`}`, x.at);
  }
  function primary() {
    const x = peek();
    if (isOp(x, '(')) { next(); const e = expr(); op(')'); return e; }
    if (x.k === 'str' || x.k === 'num' || x.k === 'dur' || x.k === 'param' || isKw(x, 'true') || isKw(x, 'false') || isKw(x, 'null')) return literal();
    if (x.k === 'id' && isOp(peek(1), '(')) {
      const fn = x.v.toLowerCase();
      if (!Object.hasOwn(FUNCS, fn)) throw new QueryError(AGGS.has(fn) ? `${fn}() is an aggregate: use it in SUMMARIZE` : `unknown function ${x.v}(): one of ${Object.keys(FUNCS).join(', ')}`, x.at);
      next(); next();
      const args = [];
      if (!isOp(peek(), ')')) for (;;) { args.push(expr()); if (isOp(peek(), ',')) { next(); continue; } break; }
      op(')');
      if (args.length !== FUNCS[fn]) throw new QueryError(`${fn}() takes ${FUNCS[fn]} arguments, got ${args.length}`, x.at);
      return { fn, args };
    }
    if (x.k === 'id') return { field: path() };
    throw new QueryError(x.k === 'end' ? 'the expression ends too soon' : `unexpected ${JSON.stringify(x.v)}`, x.at);
  }
  const assignAhead = () => peek().k === 'id' && isOp(peek(1), '=') && !isOp(peek(2), '=');

  const tree = { version: 1 };
  kw('from');
  tree.from = name('a dataset name');
  if (isKw(peek(), 'as')) { next(); tree.as = name('an alias'); }
  tree.stages = [];
  while (peek().k !== 'end') {
    const pipe = next();
    if (pipe.k !== 'pipe') throw new QueryError(`expected "|" before the next stage, got ${JSON.stringify(pipe.v)}`, pipe.at);
    const s = next(), w = s.k === 'id' ? s.v.toLowerCase() : null;
    if (w === 'since') {
      const d = next();
      if (d.k === 'param') tree.stages.push({ since: { param: d.v } });
      else if (d.k !== 'dur') throw new QueryError('SINCE takes a duration such as 30m, 6h or 7d', d.at);
      else tree.stages.push({ since: d.v });
    } else if (w === 'between') {
      const tv = x => (x.k === 'param' ? { param: x.v } : x.v);
      const a = next(); if (a.k !== 'str' && a.k !== 'num' && a.k !== 'param') throw new QueryError('BETWEEN takes a time: "2026-12-01T00:00:00Z" or epoch seconds', a.at);
      kw('and');
      const b = next(); if (b.k !== 'str' && b.k !== 'num' && b.k !== 'param') throw new QueryError('BETWEEN … AND takes a time', b.at);
      tree.stages.push({ between: [tv(a), tv(b)] });
    } else if (w === 'where') tree.stages.push({ where: expr() });
    else if (w === 'extend') {
      const list = [];
      for (;;) { const n = name('a name'); op('='); list.push({ name: n, expr: expr() }); if (isOp(peek(), ',')) { next(); continue; } break; }
      tree.stages.push({ extend: list });
    } else if (w === 'follow') {
      const rel = name('a relation (holder, gpus, node, pool)');
      kw('as');
      tree.stages.push({ follow: rel, as: name('an alias') });
    } else if (w === 'summarize') {
      const aggs = [];
      for (;;) {
        const n = name('a name for the aggregate'); op('=');
        const f = next();
        if (f.k !== 'id' || !AGGS.has(f.v.toLowerCase())) throw new QueryError(`expected an aggregate (${[...AGGS].join(', ')})${f.k === 'end' ? '' : `, got ${JSON.stringify(f.v)}`}`, f.at);
        op('(');
        const a = { name: n, fn: f.v.toLowerCase() };
        if (isOp(peek(), '*')) next();
        else if (!isOp(peek(), ')')) a.arg = expr();
        op(')');
        aggs.push(a);
        if (isOp(peek(), ',')) { next(); continue; }
        break;
      }
      const by = [];
      if (isKw(peek(), 'by')) {
        next();
        for (;;) {
          if (assignAhead()) { const n = name('a name'); op('='); by.push({ name: n, expr: expr() }); }
          else { const at = peek().at, e = expr(); if (!e.field) throw new QueryError('a computed BY needs a name: BY name = expr', at); by.push({ name: e.field, expr: e }); }
          if (isOp(peek(), ',')) { next(); continue; }
          break;
        }
      }
      tree.stages.push({ summarize: { aggs, by } });
    } else if (w === 'select') {
      const list = [];
      for (;;) { list.push(path()); if (isOp(peek(), ',')) { next(); continue; } break; }
      tree.stages.push({ select: list });
    } else if (w === 'sort') {
      const list = [];
      for (;;) {
        const f = path(); let desc = false;
        if (isKw(peek(), 'desc')) { next(); desc = true; } else if (isKw(peek(), 'asc')) next();
        list.push({ field: f, desc });
        if (isOp(peek(), ',')) { next(); continue; }
        break;
      }
      tree.stages.push({ sort: list });
    } else if (w === 'limit') {
      const n = next();
      if (n.k === 'param') tree.stages.push({ limit: { param: n.v } });
      else if (n.k !== 'num' || !Number.isInteger(n.v) || n.v < 1) throw new QueryError('LIMIT takes a whole number of rows', n.at);
      else tree.stages.push({ limit: n.v });
    } else if (w === 'degradations' || w === 'drivers') {
      const z = { metric: path() };
      if (w === 'drivers') {
        kw('from');
        z.from = [];
        for (;;) { z.from.push(path()); if (isOp(peek(), ',')) { next(); continue; } break; }
      }
      for (;;) {
        if (isKw(peek(), 'by') && z.by === undefined) { next(); z.by = path(); continue; }
        if (isKw(peek(), 'threshold') && z.threshold === undefined) {
          next(); const n = next();
          if (n.k !== 'num') throw new QueryError('THRESHOLD takes a number of MADs, such as 3', n.at);
          z.threshold = n.v; continue;
        }
        break;
      }
      tree.stages.push({ [w]: z });
    } else throw new QueryError(`unknown stage ${JSON.stringify(s.v)}: one of SINCE, BETWEEN, WHERE, EXTEND, FOLLOW, SUMMARIZE, SELECT, SORT, LIMIT, DEGRADATIONS, DRIVERS`, s.at);
  }
  return params ? tree : checkTree(tree);
}

// Binds saved-query parameters into a tree parsed with { params: true }: each $name becomes a typed literal (never
// text spliced into the query), then the tree is checked like any other. spec: { name: { type, required, default } }.
export function bind(tree, values, spec) {
  const vals = Object.assign(Object.create(null), values || {});
  for (const k of Object.keys(vals)) if (!Object.hasOwn(spec, k)) throw new QueryError(`unknown parameter "${k}": ${Object.keys(spec).join(', ') || 'this query takes none'}`);
  const valueOf = name => {
    if (!Object.hasOwn(spec, name)) throw new QueryError(`$${name} is not a parameter of this query`);
    const s = spec[name], v = Object.hasOwn(vals, name) ? vals[name] : s.default;
    if (v === undefined || v === null || v === '') { if (s.required) throw new QueryError(`missing parameter "${name}" (${s.type}${s.desc ? `: ${s.desc}` : ''})`); return null; }
    if (s.type === 'number') { const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN; if (!Number.isFinite(n)) throw new QueryError(`parameter "${name}" takes a number (got ${JSON.stringify(v)})`); return n; }
    if (s.type === 'duration') return durationOf(v, `parameter ${name}`);
    if (s.type === 'time') return toEpoch(v, `parameter ${name}`);
    if (typeof v !== 'string' && typeof v !== 'number') throw new QueryError(`parameter "${name}" takes text (got ${JSON.stringify(v)})`);
    const str = String(v);
    if (str.length > 1000) throw new QueryError(`parameter "${name}" is longer than 1000 characters`);
    return str;
  };
  const isParam = x => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length === 1 && typeof x.param === 'string';
  const walk = x => {
    if (Array.isArray(x)) return x.map(walk);
    if (x === null || typeof x !== 'object') return x;
    if (isParam(x)) return { lit: valueOf(x.param) };
    const o = {};
    for (const k of Object.keys(x)) o[k] = walk(x[k]);
    return o;
  };
  const out = walk(tree);
  // in SINCE, BETWEEN and LIMIT the parameter is the value itself, not an expression
  for (const s of out.stages || []) {
    if (s.since && typeof s.since === 'object') s.since = s.since.lit;
    if (s.limit && typeof s.limit === 'object') s.limit = s.limit.lit;
    if (Array.isArray(s.between)) s.between = s.between.map(v => (v && typeof v === 'object' ? v.lit : v));
  }
  return checkTree(out);
}

// ---- the tree: validated whether it came from text or from a caller -----------------------------------------------
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
function checkName(n, at, what = 'name') {
  if (typeof n !== 'string' || !NAME.test(n)) throw new QueryError(`${what} must be letters, digits and _ (got ${JSON.stringify(n)})`, { path: at });
  if (RESERVED.has(n)) throw new QueryError(`"${n}" is not allowed as a ${what}`, { path: at });
  return n;
}
function checkPath(s, at) {
  if (typeof s !== 'string' || !s) throw new QueryError('a field path must be text', { path: at });
  const segs = s.split('.');
  if (segs.length > 8) throw new QueryError('a field path has at most 8 parts', { path: at });
  for (const x of segs) checkName(x, at, 'field name');
  return s;
}
const only = (o, keys, at) => { for (const k of Object.keys(o)) if (!keys.includes(k)) throw new QueryError(`unknown key "${k}"`, { path: at }); };

export function checkExpr(e, at = 'expr', depth = 0) {
  if (depth > 64) throw new QueryError('the expression nests too deeply', { path: at });
  if (!isObj(e)) throw new QueryError('an expression is an object: { lit }, { field }, { op, args } or { fn, args }', { path: at });
  if (Object.hasOwn(e, 'lit')) {
    only(e, ['lit'], at);
    const v = e.lit;
    if (!(v === null || typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)))) throw new QueryError('a literal is text, a finite number, true, false or null', { path: at });
    if (typeof v === 'string' && v.length > 10000) throw new QueryError('a literal is at most 10,000 characters', { path: at });
    return e;
  }
  if (Object.hasOwn(e, 'field')) { only(e, ['field'], at); checkPath(e.field, `${at}.field`); return e; }
  if (Object.hasOwn(e, 'op')) {
    only(e, ['op', 'args'], at);
    if (typeof e.op !== 'string' || !OPS.has(e.op)) throw new QueryError(`unknown operator ${JSON.stringify(e.op)}`, { path: `${at}.op` });
    if (!Array.isArray(e.args)) throw new QueryError('args must be an array', { path: `${at}.args` });
    const n = e.args.length, want = e.op === 'not' || e.op === 'neg' || e.op === 'isnull' || e.op === 'notnull' ? 1 : e.op === 'in' ? -1 : 2;
    if (want === -1 ? n < 2 || n > 1001 : n !== want) throw new QueryError(`${e.op} takes ${want === -1 ? 'a value and 1 to 1000 literals' : want + ' argument(s)'}`, { path: `${at}.args` });
    e.args.forEach((a, i) => { checkExpr(a, `${at}.args[${i}]`, depth + 1); if (e.op === 'in' && i > 0 && !Object.hasOwn(a, 'lit')) throw new QueryError('IN takes literals', { path: `${at}.args[${i}]` }); });
    return e;
  }
  if (Object.hasOwn(e, 'fn')) {
    only(e, ['fn', 'args'], at);
    if (typeof e.fn !== 'string' || !Object.hasOwn(FUNCS, e.fn)) throw new QueryError(`unknown function ${JSON.stringify(e.fn)}`, { path: `${at}.fn` });
    if (!Array.isArray(e.args) || e.args.length !== FUNCS[e.fn]) throw new QueryError(`${e.fn} takes ${FUNCS[e.fn]} arguments`, { path: `${at}.args` });
    e.args.forEach((a, i) => checkExpr(a, `${at}.args[${i}]`, depth + 1));
    return e;
  }
  throw new QueryError('an expression is { lit }, { field }, { op, args } or { fn, args }', { path: at });
}

const toEpoch = (v, at) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/.test(v)) { const ms = Date.parse(v.length === 10 ? v + 'T00:00:00Z' : v); if (Number.isFinite(ms)) return ms / 1000; }
  throw new QueryError(`not a time: ${JSON.stringify(v)} (use "2026-12-01T00:00:00Z" or epoch seconds)`, { path: at });
};
export const durationOf = (v, at) => {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_DURATION) return v;
  const m = typeof v === 'string' && /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(v);
  if (m && +m[1] * UNIT[m[2]] > 0 && +m[1] * UNIT[m[2]] <= MAX_DURATION) return +m[1] * UNIT[m[2]];
  throw new QueryError(`not a duration up to 400d: ${JSON.stringify(v)} (seconds, or "30m", "6h", "7d")`, { path: at });
};

// Validates a tree in place and returns it normalized (durations in seconds, times in epoch seconds).
export function checkTree(tree) {
  if (!isObj(tree)) throw new QueryError('a query tree is an object: { from, as?, stages: [...] }', { path: '$' });
  only(tree, ['version', 'from', 'as', 'stages'], '$');
  if (tree.version !== undefined && tree.version !== 1) throw new QueryError('version must be 1', { path: '$.version' });
  checkName(tree.from, '$.from', 'dataset');
  if (tree.as !== undefined) checkName(tree.as, '$.as', 'alias');
  if (tree.stages === undefined) tree.stages = [];
  if (!Array.isArray(tree.stages)) throw new QueryError('stages must be an array', { path: '$.stages' });
  if (tree.stages.length > 50) throw new QueryError('at most 50 stages', { path: '$.stages' });
  let time = 0;
  tree.stages.forEach((s, i) => {
    const at = `$.stages[${i}]`;
    if (!isObj(s)) throw new QueryError('a stage is an object', { path: at });
    const k = Object.keys(s).filter(x => x !== 'as');
    if (k.length !== 1) throw new QueryError('a stage has exactly one of since, between, where, extend, follow, summarize, select, sort, limit, degradations, drivers', { path: at });
    const kind = k[0];
    if (kind !== 'follow' && Object.hasOwn(s, 'as')) throw new QueryError('"as" belongs to follow', { path: at });
    if (kind === 'since') { s.since = durationOf(s.since, `${at}.since`); time++; }
    else if (kind === 'between') {
      if (!Array.isArray(s.between) || s.between.length !== 2) throw new QueryError('between is [from, to]', { path: `${at}.between` });
      s.between = [toEpoch(s.between[0], `${at}.between[0]`), toEpoch(s.between[1], `${at}.between[1]`)];
      if (!(s.between[1] > s.between[0])) throw new QueryError('between: to must be after from', { path: `${at}.between` });
      time++;
    } else if (kind === 'where') checkExpr(s.where, `${at}.where`);
    else if (kind === 'extend') {
      if (!Array.isArray(s.extend) || !s.extend.length) throw new QueryError('extend is [{ name, expr }, …]', { path: `${at}.extend` });
      s.extend.forEach((x, j) => { if (!isObj(x)) throw new QueryError('extend items are { name, expr }', { path: `${at}.extend[${j}]` }); only(x, ['name', 'expr'], `${at}.extend[${j}]`); checkName(x.name, `${at}.extend[${j}].name`); checkExpr(x.expr, `${at}.extend[${j}].expr`); });
    } else if (kind === 'follow') { checkName(s.follow, `${at}.follow`, 'relation'); checkName(s.as, `${at}.as`, 'alias'); }
    else if (kind === 'summarize') {
      const z = s.summarize;
      if (!isObj(z)) throw new QueryError('summarize is { aggs: [...], by: [...] }', { path: `${at}.summarize` });
      only(z, ['aggs', 'by'], `${at}.summarize`);
      if (!Array.isArray(z.aggs) || !z.aggs.length) throw new QueryError('summarize needs at least one aggregate', { path: `${at}.summarize.aggs` });
      z.aggs.forEach((a, j) => {
        const ap = `${at}.summarize.aggs[${j}]`;
        if (!isObj(a)) throw new QueryError('an aggregate is { name, fn, arg? }', { path: ap });
        only(a, ['name', 'fn', 'arg'], ap); checkName(a.name, `${ap}.name`);
        if (typeof a.fn !== 'string' || !AGGS.has(a.fn)) throw new QueryError(`unknown aggregate ${JSON.stringify(a.fn)}: one of ${[...AGGS].join(', ')}`, { path: `${ap}.fn` });
        if (a.arg === undefined && a.fn !== 'count') throw new QueryError(`${a.fn}() needs an argument`, { path: ap });
        if (a.arg !== undefined) checkExpr(a.arg, `${ap}.arg`);
      });
      if (z.by === undefined) z.by = [];
      if (!Array.isArray(z.by)) throw new QueryError('by is [{ name, expr }, …]', { path: `${at}.summarize.by` });
      if (z.by.length > 10) throw new QueryError('at most 10 BY keys', { path: `${at}.summarize.by` });
      z.by.forEach((b, j) => { const bp = `${at}.summarize.by[${j}]`; if (!isObj(b)) throw new QueryError('a BY key is { name, expr }', { path: bp }); only(b, ['name', 'expr'], bp); checkPath(b.name, `${bp}.name`); checkExpr(b.expr, `${bp}.expr`); });
      const names = [...z.by.map(b => b.name), ...z.aggs.map(a => a.name)];
      const dup = names.find((n, j) => names.indexOf(n) !== j);
      if (dup) throw new QueryError(`"${dup}" is named twice`, { path: `${at}.summarize` });
    } else if (kind === 'select') {
      if (!Array.isArray(s.select) || !s.select.length || s.select.length > 100) throw new QueryError('select is 1 to 100 field paths', { path: `${at}.select` });
      s.select.forEach((f, j) => checkPath(f, `${at}.select[${j}]`));
    } else if (kind === 'sort') {
      if (!Array.isArray(s.sort) || !s.sort.length || s.sort.length > 10) throw new QueryError('sort is 1 to 10 { field, desc? }', { path: `${at}.sort` });
      s.sort.forEach((x, j) => { if (!isObj(x)) throw new QueryError('a sort key is { field, desc? }', { path: `${at}.sort[${j}]` }); only(x, ['field', 'desc'], `${at}.sort[${j}]`); checkPath(x.field, `${at}.sort[${j}].field`); if (x.desc !== undefined && typeof x.desc !== 'boolean') throw new QueryError('desc is true or false', { path: `${at}.sort[${j}].desc` }); });
    } else if (kind === 'limit') { if (!Number.isInteger(s.limit) || s.limit < 1) throw new QueryError('limit is a whole number ≥ 1', { path: `${at}.limit` }); }
    else if (kind === 'degradations' || kind === 'drivers') {
      const z = s[kind], zp = `${at}.${kind}`;
      if (!isObj(z)) throw new QueryError(`${kind} is { metric${kind === 'drivers' ? ', from: [fields]' : ''}, by?, threshold? }`, { path: zp });
      only(z, kind === 'drivers' ? ['metric', 'from', 'by', 'threshold'] : ['metric', 'by', 'threshold'], zp);
      checkPath(z.metric, `${zp}.metric`);
      if (kind === 'drivers') {
        if (!Array.isArray(z.from) || !z.from.length || z.from.length > 20) throw new QueryError('drivers.from is 1 to 20 field paths', { path: `${zp}.from` });
        z.from.forEach((f, j) => checkPath(f, `${zp}.from[${j}]`));
        const dup = z.from.find((f, j) => z.from.indexOf(f) !== j);
        if (dup) throw new QueryError(`"${dup}" is listed twice`, { path: `${zp}.from` });
        if (z.from.includes(z.metric)) throw new QueryError(`"${z.metric}" is the metric; a driver is another field`, { path: `${zp}.from` });
      }
      if (z.by !== undefined) checkPath(z.by, `${zp}.by`);
      if (z.threshold !== undefined && !(typeof z.threshold === 'number' && Number.isFinite(z.threshold) && z.threshold > 0 && z.threshold <= 20)) throw new QueryError('threshold is a number of MADs, above 0 and at most 20', { path: `${zp}.threshold` });
    }
    else throw new QueryError(`unknown stage "${kind}"`, { path: at });
  });
  if (time > 1) throw new QueryError('one SINCE or BETWEEN per query', { path: '$.stages' });
  return tree;
}

// Text back from a tree (for --explain and for showing an agent what ran).
export function format(tree) {
  const lit = v => (typeof v === 'string' ? JSON.stringify(v) : v === null ? 'null' : String(v));
  const PREC = { or: 1, and: 2, not: 3, '=': 4, '!=': 4, '<': 4, '<=': 4, '>': 4, '>=': 4, in: 4, isnull: 4, notnull: 4, '+': 5, '-': 5, '*': 6, '/': 6, neg: 7 };
  const e = (x, outer = 0) => {
    if (Object.hasOwn(x, 'lit')) return lit(x.lit);
    if (Object.hasOwn(x, 'field')) return x.field;
    if (Object.hasOwn(x, 'fn')) return `${x.fn}(${x.args.map(a => e(a)).join(', ')})`;
    const p = PREC[x.op], wrap = s => (p < outer ? `(${s})` : s), a = x.args;
    if (x.op === 'not') return wrap(`NOT ${e(a[0], p)}`);
    if (x.op === 'neg') return wrap(`-${e(a[0], p)}`);
    if (x.op === 'isnull') return wrap(`${e(a[0], p + 1)} IS NULL`);
    if (x.op === 'notnull') return wrap(`${e(a[0], p + 1)} IS NOT NULL`);
    if (x.op === 'in') return wrap(`${e(a[0], p + 1)} IN (${a.slice(1).map(v => e(v)).join(', ')})`);
    return wrap(`${e(a[0], p)} ${x.op.length > 2 ? x.op.toUpperCase() : x.op} ${e(a[1], p + 1)}`);
  };
  const iso = s => new Date(s * 1000).toISOString().replace('.000Z', 'Z');
  const out = [`FROM ${tree.from}${tree.as ? ` AS ${tree.as}` : ''}`];
  for (const s of tree.stages) {
    if (s.since !== undefined) out.push(`SINCE ${s.since % 86400 === 0 ? s.since / 86400 + 'd' : s.since % 3600 === 0 ? s.since / 3600 + 'h' : s.since % 60 === 0 ? s.since / 60 + 'm' : s.since + 's'}`);
    else if (s.between) out.push(`BETWEEN "${iso(s.between[0])}" AND "${iso(s.between[1])}"`);
    else if (s.where) out.push(`WHERE ${e(s.where)}`);
    else if (s.extend) out.push(`EXTEND ${s.extend.map(x => `${x.name} = ${e(x.expr)}`).join(', ')}`);
    else if (s.follow) out.push(`FOLLOW ${s.follow} AS ${s.as}`);
    else if (s.summarize) out.push(`SUMMARIZE ${s.summarize.aggs.map(a => `${a.name} = ${a.fn}(${a.arg ? e(a.arg) : ''})`).join(', ')}${s.summarize.by.length ? ` BY ${s.summarize.by.map(b => (b.expr.field === b.name ? b.name : `${b.name} = ${e(b.expr)}`)).join(', ')}` : ''}`);
    else if (s.select) out.push(`SELECT ${s.select.join(', ')}`);
    else if (s.sort) out.push(`SORT ${s.sort.map(x => `${x.field}${x.desc ? ' DESC' : ''}`).join(', ')}`);
    else if (s.limit) out.push(`LIMIT ${s.limit}`);
    else if (s.degradations) out.push(`DEGRADATIONS ${s.degradations.metric}${s.degradations.by ? ` BY ${s.degradations.by}` : ''}${s.degradations.threshold !== undefined ? ` THRESHOLD ${s.degradations.threshold}` : ''}`);
    else if (s.drivers) out.push(`DRIVERS ${s.drivers.metric} FROM ${s.drivers.from.join(', ')}${s.drivers.by ? ` BY ${s.drivers.by}` : ''}${s.drivers.threshold !== undefined ? ` THRESHOLD ${s.drivers.threshold}` : ''}`);
  }
  return out.join('\n| ');
}
