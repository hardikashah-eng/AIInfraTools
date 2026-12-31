// Which metrics and labels a PromQL expression reads, without evaluating it. Used by `gpu-health metrics-lint` to
// check dashboards and alert rules against upstream renames and against what the exporters actually export.
//
// A lexer and a single pass with a stack of open brackets, not a full parser: enough to tell metric names from
// function names, keywords, aggregation modifiers, label names, strings, durations and numbers, and to find
// comparisons of a metric against a number. Grafana variables ($var, ${var}, [[var]]) are tokens of their own; a
// name glued to one (vllm:${metric}) is dynamic and not checked.

// keywords that are never metric names (aggregations are recognized by the "(" or "by/without" after them)
const KEYWORDS = new Set(['by', 'without', 'on', 'ignoring', 'group_left', 'group_right', 'bool', 'and', 'or', 'unless', 'offset', 'atan2', 'inf', 'nan']);
const AGGREGATIONS = new Set(['sum', 'min', 'max', 'avg', 'group', 'stddev', 'stdvar', 'count', 'count_values', 'bottomk', 'topk', 'quantile', 'limitk', 'limit_ratio']);
const GROUPING = new Set(['by', 'without', 'on', 'ignoring', 'group_left', 'group_right']);
const COMPARE = new Set(['==', '!=', '>', '<', '>=', '<=']);
const ARITH = new Set(['+', '-', '*', '/', '%', '^']);
const SET_OPS = new Set(['and', 'or', 'unless']);
// functions whose result keeps the unit of what they wrap, so a threshold on the result is a threshold on the metric
const KEEPS_UNIT = new Set(['avg', 'min', 'max', 'topk', 'bottomk', 'quantile', 'limitk', 'limit_ratio', 'avg_over_time', 'min_over_time', 'max_over_time',
  'last_over_time', 'quantile_over_time', 'mad_over_time', 'abs', 'ceil', 'floor', 'round', 'clamp', 'clamp_min', 'clamp_max', 'sort', 'sort_desc',
  'sort_by_label', 'sort_by_label_desc', 'label_replace', 'label_join', 'predict_linear']);
const SUMS = new Set(['sum', 'sum_over_time']);
// functions whose string arguments at these positions are label names
const LABEL_ARGS = { label_replace: i => i === 1 || i === 3, label_join: i => i === 1 || i >= 3, sort_by_label: i => i >= 1, sort_by_label_desc: i => i >= 1 };
const ABSENT = new Set(['absent', 'absent_over_time']);

const VAR = String.raw`\$\{[^}]*\}|\$[A-Za-z_]\w*|\[\[[^\][]*\]\]`;
// [[var]] glues to a name only in front: m[[[interval]]] is a range with a variable in it
const IDENT_RE = new RegExp(String.raw`^(?:[A-Za-z_:]|${VAR})(?:[\w:]|\$\{[^}]*\}|\$[A-Za-z_]\w*)*`);
const VAR_RE = new RegExp(`^(?:${VAR})$`);
const DURATION_RE = /^(?:\d+(?:\.\d+)?(?:ms|[smhdwy]))+(?![\w:])/;
const NUMBER_RE = /^(?:0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?![\w:])/;
const OPS = ['==', '!=', '<=', '>=', '=~', '!~', '<', '>', '=', '+', '-', '*', '/', '%', '^', '@', '(', ')', '{', '}', '[', ']', ',', ':'];

export function tokenize(expr) {
  const s = String(expr ?? ''), out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1, v = '';
      while (j < s.length && s[j] !== c) { if (s[j] === '\\' && c !== '`' && j + 1 < s.length) { v += s[j + 1]; j += 2; } else v += s[j++]; }
      out.push({ t: 'str', v, at: i }); i = j + 1; continue;
    }
    const rest = s.slice(i);
    let m;
    if ((m = rest.match(DURATION_RE))) { out.push({ t: 'dur', v: m[0], at: i }); i += m[0].length; continue; }
    if ((m = rest.match(NUMBER_RE))) { out.push({ t: 'num', v: Number(m[0]), at: i }); i += m[0].length; continue; }
    if ((m = rest.match(IDENT_RE))) {
      const v = m[0];
      const t = VAR_RE.test(v) ? 'var' : new RegExp(VAR).test(v) ? 'dyn' : 'id';
      out.push({ t, v, at: i }); i += v.length; continue;
    }
    const op = OPS.find(o => rest.startsWith(o));
    out.push({ t: 'op', v: op || c, at: i }); i += (op || c).length;
  }
  return out;
}

// { metrics: [{ name, inAbsent, fn }], labels: [{ name, context, op?, value? }] (op and value on matchers), comparisons: [{ metrics, op, value }], dynamic: [names] }
export function extract(expr) {
  const toks = tokenize(expr);
  const metrics = [], labels = [], dynamic = [];
  const stack = []; // open brackets: { kind: 'func'|'labels'|'paren'|'brace'|'range', name, arg }
  let pendingGroup = false; // "by"/"without"/… seen: the next "(" opens a label list
  const top = () => stack[stack.length - 1];
  const inAbsent = () => stack.some(f => f.kind === 'func' && ABSENT.has(f.name));
  // the innermost function the metric is read by (rate in sum(rate(x[5m]))), or null
  const innerFn = () => { for (let i = stack.length - 1; i >= 0; i--) if (stack[i].kind === 'func') return stack[i].name; return null; };
  const next = k => toks[k + 1];
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k], f = top();
    tk.depth = stack.filter(x => x.kind !== 'brace' && x.kind !== 'range').length;
    // inside [...]: a range or subquery (durations, ":", variables): nothing to read
    if (f && f.kind === 'range') {
      if (tk.v === '[' && tk.t === 'op') stack.push({ kind: 'range' });
      else if (tk.v === ']' && tk.t === 'op') stack.pop();
      tk.skip = true; continue;
    }
    // inside {...}: label matchers
    if (f && f.kind === 'brace') {
      tk.skip = true;
      if (tk.t === 'op' && tk.v === '}') { stack.pop(); continue; }
      if (tk.t === 'id' && next(k) && next(k).t === 'op' && /^(=|!=|=~|!~)$/.test(next(k).v)) {
        const op = next(k).v, val = toks[k + 2];
        if (tk.v === '__name__') {
          if (val && val.t === 'str') {
            const names = op === '=' ? [val.v] : op === '=~' && /^[A-Za-z_:][\w:]*(\|[A-Za-z_:][\w:]*)*$/.test(val.v) ? val.v.split('|') : [];
            for (const n of names) metrics.push({ name: n, inAbsent: inAbsent(), fn: innerFn(), at: tk.at });
            if (names.length) tk.metric = names;
          }
        } else labels.push({ name: tk.v, context: 'matcher', op, value: val && val.t === 'str' ? val.v : null });
        k += 2; continue;
      }
      // {"metric.name", label="x"}: a quoted metric name in the braces (Prometheus 3)
      if (tk.t === 'str') {
        const pv = toks[k - 1], nv = next(k);
        if (pv && pv.t === 'op' && (pv.v === '{' || pv.v === ',') && (!nv || (nv.t === 'op' && (nv.v === ',' || nv.v === '}')))) { metrics.push({ name: tk.v, inAbsent: inAbsent(), fn: innerFn(), at: tk.at }); tk.metric = [tk.v]; }
      }
      continue;
    }
    if (f && f.kind === 'labels') {
      if (tk.t === 'op' && tk.v === ')') { stack.pop(); tk.depth--; continue; }
      if (tk.t === 'id' || tk.t === 'str') labels.push({ name: tk.v, context: 'grouping' });
      tk.skip = true; continue;
    }
    if (tk.t === 'op') {
      if (tk.v === '(') {
        const prev = toks[k - 1];
        if (pendingGroup) { stack.push({ kind: 'labels' }); pendingGroup = false; }
        else if (prev && prev.t === 'id' && prev.fn) stack.push({ kind: 'func', name: prev.v, arg: 0 });
        else stack.push({ kind: 'paren' });
        continue;
      }
      if (tk.v === ')') { stack.pop(); tk.depth--; continue; }
      if (tk.v === '[') { stack.push({ kind: 'range' }); tk.skip = true; continue; }
      if (tk.v === '{') { stack.push({ kind: 'brace' }); tk.skip = true; continue; }
      if (tk.v === ',' && f && f.kind === 'func') f.arg++;
      continue;
    }
    if (tk.t === 'str') {
      if (f && f.kind === 'func' && LABEL_ARGS[f.name] && LABEL_ARGS[f.name](f.arg)) labels.push({ name: tk.v, context: 'function' });
      continue;
    }
    if (tk.t === 'dyn') { dynamic.push(tk.v); continue; }
    if (tk.t !== 'id') continue;
    const nx = next(k), lower = tk.v.toLowerCase();
    if (lower === 'offset') { if (nx && nx.t === 'op' && nx.v === '-') nx.skip = true; continue; } // offset -5m: not a subtraction
    if (GROUPING.has(tk.v)) { if (nx && nx.t === 'op' && nx.v === '(') pendingGroup = true; continue; }
    if (KEYWORDS.has(lower)) continue;
    if (nx && nx.t === 'op' && nx.v === '(') { tk.fn = true; continue; } // a function or an aggregation
    if (AGGREGATIONS.has(tk.v) && nx && nx.t === 'id' && (nx.v === 'by' || nx.v === 'without')) { tk.fn = true; tk.agg = true; continue; }
    if (prevIsAt(toks, k)) continue; // @ start() / @ end()
    tk.metric = [tk.v];
    metrics.push({ name: tk.v, inAbsent: inAbsent(), fn: innerFn(), at: tk.at });
  }
  return { metrics, labels, dynamic, comparisons: comparisons(toks) };
}

const prevIsAt = (toks, k) => toks[k - 1] && toks[k - 1].t === 'op' && toks[k - 1].v === '@';

// a comparison of an operand that reads metrics against a number literal: x > 80, 80 < x, x > bool 80
function comparisons(toks) {
  const out = [];
  const boundary = (tk, d) => tk.depth < d || (tk.depth === d && !tk.skip && ((tk.t === 'op' && (tk.v === ',' || COMPARE.has(tk.v))) || (tk.t === 'id' && SET_OPS.has(tk.v))));
  const isEnd = (tk, d) => !tk || boundary(tk, d);
  const is = (tk, t, v) => tk && tk.t === t && tk.v === v;
  // the other operand is a number standing alone: "x > 80", "x > bool -1", "80 < x"
  const rightLiteral = (k, d) => {
    let j = k + 1, sign = 1;
    if (is(toks[j], 'id', 'bool')) j++;
    if (is(toks[j], 'op', '-')) { sign = -1; j++; }
    return toks[j] && toks[j].t === 'num' && isEnd(toks[j + 1], d) ? sign * toks[j].v : null;
  };
  const leftLiteral = (k, d) => {
    let j = k - 1, sign = 1;
    if (!toks[j] || toks[j].t !== 'num') return null;
    const n = toks[j].v;
    if (is(toks[j - 1], 'op', '-') && isEnd(toks[j - 2], d)) { sign = -1; j--; }
    return isEnd(toks[j - 1], d) ? sign * n : null;
  };
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t !== 'op' || !COMPARE.has(tk.v) || tk.skip) continue;
    const d = tk.depth;
    for (const [dir, value] of [[-1, rightLiteral(k, d)], [1, leftLiteral(k, d)]]) {
      if (value == null) continue;
      const span = [];
      for (let j = k + dir; j >= 0 && j < toks.length && !boundary(toks[j], d); j += dir) span.push(toks[j]);
      const names = span.flatMap(x => x.metric || []);
      if (!names.length) continue;
      // arithmetic, a variable, or a function that changes the unit (rate, count…) puts the threshold on something else;
      // a sum keeps the unit but not the range (a per-pod sum of ratios can exceed 1)
      const scaled = span.some(x => !x.skip && ((x.t === 'op' && ARITH.has(x.v)) || (x.fn && !KEEPS_UNIT.has(x.v) && !SUMS.has(x.v)) || x.t === 'var' || x.t === 'dyn'));
      const summed = span.some(x => x.fn && SUMS.has(x.v));
      out.push({ metrics: [...new Set(names)], op: tk.v, value, scaled, summed });
    }
  }
  return out;
}

// Grafana's templating query functions: label_values(metric, label), label_values(label), query_result(expr),
// metrics(regex), label_names(). → { expr, label } (either may be null)
export function grafanaQuery(q) {
  const s = String(q ?? '').trim();
  let m;
  if ((m = s.match(/^label_values\(\s*([\s\S]*?)\s*\)$/))) {
    const args = splitTop(m[1]);
    if (args.length === 1) return { expr: null, label: args[0].trim() || null };
    return { expr: args.slice(0, -1).join(',').trim() || null, label: args[args.length - 1].trim() || null };
  }
  if ((m = s.match(/^query_result\(\s*([\s\S]*)\s*\)$/))) return { expr: m[1].trim(), label: null };
  if (/^(metrics|label_names)\(/.test(s)) return { expr: null, label: null };
  return { expr: s || null, label: null };
}

// split on commas outside brackets and quotes
function splitTop(s) {
  const out = []; let depth = 0, q = null, cur = '';
  for (const c of s) {
    if (q) { if (c === q) q = null; cur += c; continue; }
    if (c === '"' || c === "'" || c === '`') q = c;
    else if ('({['.includes(c)) depth++;
    else if (')}]'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
