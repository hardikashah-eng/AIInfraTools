// `gpu-health metrics-lint`: Grafana dashboards and Prometheus alert and recording rules that upstream metric renames
// broke without an error. Panels go blank and alerts stop firing when an exporter upgrade renames a metric or a
// label; nothing in Grafana or Prometheus says so. This reads the dashboards and rule files you already have, checks
// every query against a curated map of verified upstream renames (metric-renames.mjs: dcgm-exporter, Dynamo, the
// OpenTelemetry GenAI conventions, AMD device-metrics-exporter) and series that go blank only in some configurations
// (AMD's high-resolution mode, fields a newer AMD driver deprecates), and, when you give the /metrics text of the
// exporters you run, against what they actually export. Read-only: it never writes the files.
import path from 'node:path';
import { extract, grafanaQuery } from './promql.mjs';
import { parseYamlDocs } from './yaml.mjs';
import { RENAME_BY_FROM, LABEL_BY_FROM, UNIT_BY_FROM, CONDITIONAL_BY_METRIC, CONDITIONAL_BY_LABEL, VALUE_CHANGE_BY_LABEL } from './metric-renames.mjs';

export class UsageError extends Error { constructor(m) { super(m); this.exitCode = 2; } }

// ---- inputs ---------------------------------------------------------------------------------------------------------

function documents(text, file) {
  const s = String(text);
  if (/^\s*[{[]/.test(s)) {
    try { const v = JSON.parse(s); return Array.isArray(v) ? v : [v]; } catch { /* YAML flow or broken JSON: try YAML */ }
  }
  try { return parseYamlDocs(s); } catch (e) {
    if (/^#\s*(HELP|TYPE)\s/m.test(s)) throw new UsageError(`${file}: looks like Prometheus /metrics text; give it with --scrape`);
    throw new UsageError(`${file}: not JSON or YAML (${e.message})`);
  }
}

const isGrafana = d => d && typeof d === 'object' && (Array.isArray(d.panels) || Array.isArray(d.rows) || (d.templating && Array.isArray(d.templating.list)));
const ruleGroups = d => (d && Array.isArray(d.groups) ? d.groups : d && d.spec && Array.isArray(d.spec.groups) ? d.spec.groups : null);

function grafanaQueries(d, out) {
  const target = (where, t) => {
    const expr = typeof t.expr === 'string' ? t.expr : null;
    if (expr && expr.trim()) out.push({ kind: 'panel', where, expr, legend: typeof t.legendFormat === 'string' ? t.legendFormat : null });
  };
  const walk = (panels, row) => {
    for (const p of panels || []) {
      if (!p || typeof p !== 'object') continue;
      const title = p.title ? `"${p.title}"` : `id ${p.id ?? '?'}`;
      const where = `panel ${title}${row ? ` (row "${row}")` : ''}`;
      for (const t of p.targets || []) if (t && typeof t === 'object') target(where, t);
      if (Array.isArray(p.panels)) walk(p.panels, p.type === 'row' ? p.title : row); // a collapsed row keeps its panels inside it
    }
  };
  walk(d.panels);
  for (const r of d.rows || []) walk(r && r.panels, r && r.title); // the schema before Grafana 5
  for (const v of (d.templating && d.templating.list) || []) {
    if (!v || (v.type && v.type !== 'query')) continue;
    const qs = [typeof v.query === 'string' ? v.query : v.query && typeof v.query.query === 'string' ? v.query.query : null, typeof v.definition === 'string' ? v.definition : null];
    for (const q of [...new Set(qs.filter(x => x && x.trim()))]) {
      const g = grafanaQuery(q);
      if (g.expr || g.label) out.push({ kind: 'variable', where: `variable $${v.name || '?'}`, expr: g.expr || q, label: g.label, promql: !!g.expr });
    }
  }
  for (const a of (d.annotations && d.annotations.list) || []) {
    if (a && typeof a.expr === 'string' && a.expr.trim()) out.push({ kind: 'annotation', where: `annotation "${a.name || '?'}"`, expr: a.expr });
  }
}

// one dashboard or rule file → { file, type, queries, records }
export function loadQueryFile(text, file) {
  const queries = [], records = [], types = new Set();
  const visit = d => {
    if (!d || typeof d !== 'object') return;
    if (Array.isArray(d.items) && d.kind === 'List') { d.items.forEach(visit); return; }
    const dash = d.dashboard && typeof d.dashboard === 'object' ? d.dashboard : d; // Grafana's API wraps the model
    if (isGrafana(dash)) { types.add('grafana'); grafanaQueries(dash, queries); return; }
    const groups = ruleGroups(d);
    if (!groups) return;
    types.add(d.kind === 'PrometheusRule' || d.spec ? 'prometheusrule' : 'rules');
    for (const g of groups) {
      for (const r of (g && g.rules) || []) {
        if (!r || r.expr == null) continue;
        const kind = r.alert ? 'alert' : 'record';
        if (r.record) records.push(String(r.record));
        queries.push({ kind, where: `${kind} ${r.alert || r.record || '?'}${g.name ? ` (group ${g.name})` : ''}`, expr: String(r.expr) });
      }
    }
  };
  documents(text, file).forEach(visit);
  if (!types.size) throw new UsageError(`${file}: not a Grafana dashboard or a Prometheus rule file (no panels, rows, templating or groups found)`);
  return { file, type: [...types].sort().join('+'), queries, records };
}

// Prometheus text exposition (/metrics) → the series names it exports, its declared families and its label names
export function parseScrape(text, file) {
  const samples = new Set(), families = new Map(), labels = new Set(), values = new Map(); // values: only for labels whose values an upstream release rewrites
  for (const line of String(text).split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    let m;
    if ((m = l.match(/^#\s*TYPE\s+([A-Za-z_:][\w:]*)\s+(\w+)/))) { families.set(m[1], m[2].toLowerCase()); continue; }
    if ((m = l.match(/^#\s*HELP\s+([A-Za-z_:][\w:]*)/))) { if (!families.has(m[1])) families.set(m[1], 'untyped'); continue; }
    if (l[0] === '#') continue;
    if (!(m = l.match(/^([A-Za-z_:][\w:]*)\s*(\{(.*)\})?\s+\S/))) continue;
    samples.add(m[1]);
    if (m[3]) for (const x of m[3].matchAll(/([A-Za-z_]\w*)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) {
      labels.add(x[1]);
      if (VALUE_CHANGE_BY_LABEL[x[1]]) { if (!values.has(x[1])) values.set(x[1], new Set()); values.get(x[1]).add(x[2]); }
    }
  }
  // a family declared by # TYPE exports these series even before it has samples
  const SUFFIX = { histogram: ['_bucket', '_sum', '_count', '_created'], gaugehistogram: ['_bucket', '_gsum', '_gcount'], summary: ['', '_sum', '_count', '_created'],
    counter: ['_total', '_created'], info: ['_info'], stateset: [''], gauge: [''], untyped: [''], unknown: [''] };
  const names = new Set(samples);
  for (const [f, type] of families) {
    for (const sfx of SUFFIX[type] || ['']) names.add(f + sfx);
    if (type === 'counter' && f.endsWith('_total')) names.add(f);
  }
  return { file, samples, families, labels, names, values };
}

// ---- checks ---------------------------------------------------------------------------------------------------------

// runtime and HTTP metrics every exporter has: a scrape of one exporter says nothing about another's
const GENERIC = new Set(['process', 'go', 'python', 'promhttp', 'scrape', 'up', 'http', 'net', 'ALERTS', 'ALERTS_FOR_STATE']);
export const prefixOf = n => { const i = n.indexOf(':'); if (i > 0) return n.slice(0, i); const j = n.indexOf('_'); return j > 0 ? n.slice(0, j) : n; };

function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) { cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); best = Math.min(best, cur[j]); }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// the series a missing name most likely meant: ±_total, ":"↔"_", a known rename, or a name ≤ 3 edits away
export function nearMatch(name, names) {
  const tries = [name + '_total', name.replace(/_total$/, ''), name.replace(/:/g, '_'), name.replace('_', ':'), RENAME_BY_FROM[name] && RENAME_BY_FROM[name].to, UNIT_BY_FROM[name] && UNIT_BY_FROM[name].to];
  for (const t of tries) if (t && t !== name && names.has(t)) return t;
  if (name.length < 8) return null;
  let best = null, bd = 4;
  for (const n of names) { const d = editDistance(name, n, 3); if (d < bd) { bd = d; best = n; } }
  return best;
}

// "_ratio" metrics that are not 0–1, so a threshold above 1 is right (each with where its scale is documented)
const NOT_UNIT_RATIO = {
  dynamo_tokio_worker_busy_ratio: '0–1000 (mean poll time rescaled; see the Dynamo metrics catalog)',
};

// Functions that only mean something on one metric type (Prometheus: rate, irate and increase "should only be used with
// counters", resets is for counters; delta, idelta, deriv and predict_linear "should only be used with gauges").
const COUNTER_FNS = new Set(['rate', 'irate', 'increase', 'resets']);
const GAUGE_FNS = new Set(['delta', 'idelta', 'deriv', 'predict_linear']);
const PROM_FUNCTIONS = 'https://prometheus.io/docs/prometheus/latest/querying/functions/';
// dcgm-exporter 4.6.0-4.8.3 (2026-07-15): "NVLink bandwidth metrics corrected from counters to gauges" (#658); the
// release notes name no fields, so this only adds context to a finding the scrape's # TYPE already proves
const NVLINK_GAUGES = { release: 'dcgm-exporter 4.6.0-4.8.3', note: 'dcgm-exporter 4.6.0-4.8.3 (2026-07-15) moved NVLink bandwidth metrics from counters to gauges (#658): a panel or alert written for the counters reads the new gauges wrong.', source: 'https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html' };
// a gauge whose name says it only grows: exporters often type cumulative error and event counts as gauges, and
// increase()/rate() over them is the usual idiom, so such a name is not flagged on its own type
export const CUMULATIVE_NAME = /(_total|_count|_sum|_bucket|_errors?|_counter|_retries|_replays?|_violations?|_drops?|_failures?|_accumulated|_accum|_energy)$/i;
// the type a scrape declares for a series: its family's # TYPE (x_total is counter x's), counter and gauge only
export function typeIn(scrape, name) {
  const t = scrape.families.get(name);
  if (t) return t === 'counter' || t === 'gauge' ? t : null;
  if (name.endsWith('_total') && scrape.families.get(name.slice(0, -6)) === 'counter') return 'counter';
  return null;
}

const BLANK = { panel: 'this panel is blank', variable: 'this variable has no values', annotation: 'this annotation never shows', alert: 'this alert can never fire', record: 'this recording rule records nothing' };
const BREAKS = { panel: 'this panel goes blank', variable: 'this variable loses its values', annotation: 'this annotation stops showing', alert: 'this alert stops firing', record: 'this recording rule stops recording' };
const SEVERITIES = ['error', 'warning', 'info'];
// the value of an exact matcher on label in the query (gen_ai_token_type="output"), or null for none, a regex or !=
export function variantOf(expr, label) {
  if (!label) return null;
  const m = new RegExp(`(?:^|[{,\\s])${label}\\s*=\\s*(["'\`])([^"'\`]*)\\1`).exec(String(expr));
  return m ? m[2] : null;
}
const fmt = v => (Math.abs(v) >= 1e6 ? String(v) : String(+v.toPrecision(6)));

export function metricsLint({ files = [], scrapes = [] } = {}) {
  const loaded = files.map(f => loadQueryFile(f.text, f.file));
  const sc = scrapes.map(s => parseScrape(s.text, s.file));
  const hasScrape = sc.length > 0;
  const names = new Set(sc.flatMap(s => [...s.names]));
  const scrapeLabels = new Set(sc.flatMap(s => [...s.labels]));
  const scope = new Set([...names].map(prefixOf).filter(p => !GENERIC.has(p)));
  const records = new Set(loaded.flatMap(f => f.records));
  const scrapeNames = sc.map(s => path.basename(s.file)).join(', ');
  const has = n => names.has(n); // a series the scrapes export
  const families = new Set(sc.flatMap(s => [...s.families.keys()]));
  const hasFamily = n => has(n) || families.has(n); // or a family they declare (a histogram's base name)
  const findings = [], seen = new Set(), unchecked = new Set(), metricsSeen = new Set();
  const add = x => {
    const k = [x.file, x.where, x.expr, x.rule, x.metric, x.label].join('\u0000');
    if (seen.has(k)) return;
    seen.add(k); findings.push(x);
  };
  let queryCount = 0;
  for (const f of loaded) {
    for (const q of f.queries) {
      queryCount++;
      const ex = q.kind === 'variable' && !q.promql ? { metrics: [], labels: [], comparisons: [] } : extract(q.expr);
      const base = { file: f.file, where: q.where, kind: q.kind, expr: q.expr };
      // a metric counts as inside absent() only when every use of it is
      const uses = new Map();
      for (const m of ex.metrics) uses.set(m.name, (uses.get(m.name) ?? true) && m.inAbsent);
      const covered = new Set(); // metrics a rename or unit finding already explains
      for (const [name, onlyAbsent] of uses) {
        metricsSeen.add(name);
        const r = RENAME_BY_FROM[name];
        if (r) {
          // a matcher on the variant label (gen_ai_token_type="output") picks the replacement; without one, any of them
          const v = r.variants ? r.variants[variantOf(q.expr, r.variantLabel)] : null;
          const tos = v ? [v.to] : [r.to, ...Object.values(r.variants || {}).map(x => x.to).filter(t => t !== r.to)];
          const toText = tos.length > 1 ? `${tos.slice(0, -1).join(', ')} and ${tos[tos.length - 1]}` : tos[0];
          const sev = hasScrape && tos.some(hasFamily) && !has(r.from) ? 'error' : hasScrape && has(r.from) ? 'info' : 'warning';
          if (sev !== 'warning') covered.add(name); // with neither name in the scrape, `absent` says so too
          const firesAlways = onlyAbsent && q.kind === 'alert';
          const exported = tos.filter(hasFamily);
          const msg = sev === 'error' ? `${r.release} replaces ${r.from} with ${toText}. The scrape (${scrapeNames}) exports ${exported.join(' and ')} and not ${r.from}, so ${firesAlways ? 'this absent() alert fires all the time' : BLANK[q.kind]}.`
            : sev === 'info' ? `${r.release} replaces ${r.from} with ${toText}. The scrape (${scrapeNames}) still exports ${r.from}, so this works today; migrate before the exporter is upgraded.${r.mixed ? ' ' + r.mixed : ''}`
              : `${r.release} replaces ${r.from} with ${toText}; ${firesAlways ? 'this absent() alert fires all the time' : BREAKS[q.kind]} once the exporter is upgraded${hasScrape ? ' (the scrapes given export neither name)' : ' (give --scrape to check which name yours exports)'}.`;
          const sug = r.meaning === 'same' ? `replace ${r.from} with ${r.to}; while both versions run, (${r.to} or ${r.from}) covers both`
            : `the replacement measures something different, so rewrite the query rather than swap the name: ${v ? v.rewrite : r.rewrite}`;
          add({ ...base, metric: name, label: null, rule: 'renamed', severity: sev, message: `${msg} ${r.note}`, suggestion: sug, source: r.source });
        }
        const u = UNIT_BY_FROM[name];
        if (u && hasScrape && !has(u.from) && has(u.to)) {
          covered.add(name);
          const cmp = ex.comparisons.find(c => !c.scaled && c.metrics.includes(name));
          add({ ...base, metric: name, label: null, rule: 'unit-change', severity: 'error',
            message: `The scrape (${scrapeNames}) exports ${u.to} (${u.toUnit}) and not ${u.from} (${u.fromUnit}), so ${BLANK[q.kind]}. ${u.release} added the unit-bearing field.`,
            suggestion: `use ${u.to} and ${u.how}${cmp ? `: ${u.to} ${cmp.op} ${fmt(cmp.value * u.factor)}` : ''}`, source: u.source });
        }
        // series that are not renamed but go blank (or read wrong) in some configurations: AMD device-metrics-exporter's
        // high-resolution mode, fields a newer driver deprecates
        const c = CONDITIONAL_BY_METRIC[name];
        if (c) {
          const missing = hasScrape && scope.has(prefixOf(name)) && !has(name) && !records.has(name);
          const why = c.effect === 'deprecated' ? `is deprecated when ${c.when}` : c.effect === 'unreliable' ? `has a known issue while ${c.when}` : `is not exported while ${c.when}`;
          let sev, msg;
          if (c.effect !== 'unreliable' && missing) {
            covered.add(name);
            sev = 'error';
            msg = `No scrape (${scrapeNames}) exports ${name}, though they export other ${prefixOf(name)} metrics, so ${onlyAbsent && q.kind === 'alert' ? 'this absent() alert fires all the time' : BLANK[q.kind]}. In ${c.release}, ${name} ${why}: the likely reason.`;
          } else if (c.effect !== 'unreliable' && hasScrape && has(name)) {
            sev = 'info';
            msg = `In ${c.release}, ${name} ${why}. The scrape (${scrapeNames}) exports it, so this works today; ${BREAKS[q.kind]} on nodes where that changes.`;
          } else {
            sev = c.effect === 'unreliable' ? 'info' : c.noScrape;
            msg = c.effect === 'unreliable' ? `In ${c.release}, ${name} ${why}; trust it less on those nodes.`
              : `In ${c.release}, ${name} ${why}; ${BREAKS[q.kind]} on those nodes${hasScrape ? '' : ' (give --scrape to see whether yours still exports it)'}.`;
          }
          add({ ...base, metric: name, label: null, rule: 'conditional', severity: sev, message: `${msg} ${c.note}`, suggestion: c.fix, source: c.source });
        }
        if (!hasScrape || has(name) || records.has(name) || covered.has(name)) continue;
        if (!scope.has(prefixOf(name))) { unchecked.add(name); continue; }
        if (onlyAbsent) continue; // absent(x) is meant to fire when x is missing
        const near = nearMatch(name, names);
        add({ ...base, metric: name, label: null, rule: 'absent', severity: 'error',
          message: `No scrape (${scrapeNames}) exports ${name}, though they export other ${prefixOf(name)} metrics, so ${BLANK[q.kind]}.`,
          suggestion: near ? `did you mean ${near}?` : 'check the exporter\'s version and its collector list (a field that isn\'t collected isn\'t exported)', source: null });
      }
      // a function for one metric type on a series the scrapes declare the other (or declare differently)
      for (const m of hasScrape ? ex.metrics : []) {
        if (!m.fn || !(COUNTER_FNS.has(m.fn) || GAUGE_FNS.has(m.fn))) continue;
        const want = COUNTER_FNS.has(m.fn) ? 'counter' : 'gauge', other = want === 'counter' ? 'gauge' : 'counter';
        const typed = sc.map(s => [path.basename(s.file), typeIn(s, m.name)]).filter(([, t]) => t);
        const wrong = typed.filter(([, t]) => t === other).map(([f]) => f), right = typed.filter(([, t]) => t === want).map(([f]) => f);
        if (!wrong.length) continue;
        const nv = /^DCGM_/.test(m.name) && /NVLINK/i.test(m.name) ? NVLINK_GAUGES : null;
        if (want === 'counter' && !right.length && !nv && CUMULATIVE_NAME.test(m.name)) continue; // a cumulative count typed gauge
        const effect = want === 'counter'
          ? `${m.fn}() treats every drop in a gauge as a counter reset and adds it back, so the result is not a rate of anything`
          : `a counter reset (an exporter, driver or GPU restart) shows as a large negative ${m.fn === 'deriv' || m.fn === 'predict_linear' ? 'slope' : 'change'}`;
        const harm = want === 'counter' ? (q.kind === 'alert' ? 'this alert fires on noise or never' : q.kind === 'record' ? 'this rule records a number that means nothing' : 'this shows a number that means nothing')
          : (q.kind === 'alert' ? 'this alert can fire falsely on a restart' : 'this dips below zero on every restart');
        const msg = right.length
          ? `The scrapes disagree on ${m.name}: ${wrong.join(', ')} declare${wrong.length === 1 ? 's' : ''} it a ${other}, ${right.join(', ')} a ${want} (exporter versions differ). ${m.fn}() is for ${want}s, so on the ${other} side ${effect}.`
          : `${m.fn}() is for ${want}s, and the scrape (${wrong.join(', ')}) declares ${m.name} a ${other}: ${effect}, so ${harm}.`;
        const fix = want === 'counter'
          ? `read the gauge directly (${m.name}, or avg_over_time(${m.name}[5m]) to smooth it)${right.length ? `; while both exporter versions run, split the panel or rule by the exporter's version` : ''}`
          : `use ${m.fn === 'deriv' || m.fn === 'predict_linear' ? 'rate()' : 'increase()'} on a counter, which handles resets`;
        // an error only where the type is known to have changed; a gauge read with rate() may be a cumulative count the
        // exporter types loosely, so on its own it is info
        const sev = nv ? 'error' : right.length ? 'warning' : want === 'counter' ? 'info' : 'warning';
        const loose = sev === 'info' ? ` Some exporters declare cumulative counts as gauges: if ${m.name} only ever grows, the query is right and the declared type is what is off.` : '';
        add({ ...base, metric: m.name, label: null, rule: 'metric-type', severity: sev,
          message: `${msg}${nv ? ` ${nv.note}` : loose}`, suggestion: fix, source: nv ? nv.source : PROM_FUNCTIONS });
      }
      // labels: matchers, by()/without()/on(), label_values(), label_replace(), and {{label}} in legends
      const labelUses = new Set([...(ex.labels || []).map(l => l.name), ...(q.label ? [q.label] : []), ...[...String(q.legend || '').matchAll(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g)].map(m => m[1])]);
      for (const l of labelUses) {
        const c = CONDITIONAL_BY_LABEL[l];
        if (c) {
          const carried = hasScrape && scrapeLabels.has(l);
          add({ ...base, metric: null, label: l, rule: 'conditional', severity: c.noScrape,
            message: `In ${c.release}, the label ${l} is not exported while ${c.when}; matchers, groupings and legends on it come up empty on those nodes${carried ? ` (the scrape, ${scrapeNames}, carries it today)` : ''}. ${c.note}`,
            suggestion: c.fix, source: c.source });
        }
        const r = LABEL_BY_FROM[l];
        if (!r) continue;
        if (r.to == null) { // removed: the replacements split by metric name instead
          const sev = hasScrape && scrapeLabels.has(r.from) ? 'info' : hasScrape && r.replacedBy.some(hasFamily) ? 'error' : 'warning';
          const msg = sev === 'error' ? `${r.release} removes the label ${r.from}. The scrape (${scrapeNames}) exports the replacement metrics without it, so matchers, groupings and legends on it come up empty${q.kind === 'variable' ? ' and this variable has no values' : ''}.`
            : sev === 'info' ? `${r.release} removes the label ${r.from}. The scrape (${scrapeNames}) still carries it; migrate before the emitters are upgraded.`
              : `${r.release} removes the label ${r.from}; matchers, groupings and legends on it come up empty once the emitters are upgraded${hasScrape ? ' (the scrapes given carry neither it nor the replacement metrics)' : ''}.`;
          add({ ...base, metric: null, label: l, rule: 'renamed', severity: sev, message: `${msg} ${r.note}`, suggestion: `split by metric name instead of by ${r.from}: ${r.replacedBy.slice(0, 2).join(' and ')}`, source: r.source });
          continue;
        }
        const sev = hasScrape && scrapeLabels.has(r.to) && !scrapeLabels.has(r.from) ? 'error' : hasScrape && scrapeLabels.has(r.from) ? 'info' : 'warning';
        const when = r.upgradeWhen || 'the exporter is upgraded'; // who moves: an exporter release, or an emitter's semantic conventions
        const msg = sev === 'error' ? `${r.release} renamed the label ${r.from} to ${r.to}. The scrape (${scrapeNames}) carries ${r.to} and not ${r.from}, so matchers, groupings and legends on it come up empty${q.kind === 'variable' ? ' and this variable has no values' : ''}.`
          : sev === 'info' ? `${r.release} renames the label ${r.from} to ${r.to}. The scrape (${scrapeNames}) still carries ${r.from}; migrate before ${when}.`
            : `${r.release} renames the label ${r.from} to ${r.to}; matchers, groupings and legends on it come up empty once ${when}${hasScrape ? ' (the scrapes given carry neither label)' : ''}.`;
        add({ ...base, metric: null, label: l, rule: 'renamed', severity: sev, message: `${msg} ${r.note}`, suggestion: `use the label ${r.to} (in matchers, by()/without()/on(), label_values() and legends)`, source: r.source });
      }
      // label values an upstream release rewrites (the label keeps its name): a matcher on the old form selects nothing
      for (const l of ex.labels || []) {
        const c = l.context === 'matcher' && l.value !== null && l.value !== undefined ? VALUE_CHANGE_BY_LABEL[l.name] : null;
        if (!c || !c.matches(l.op, l.value)) continue;
        const seenValues = [...new Set(sc.flatMap(s => [...(s.values.get(l.name) || [])]))];
        const oldNow = seenValues.filter(c.old), newNow = seenValues.filter(c.now);
        const sev = newNow.length && !oldNow.length ? 'error' : oldNow.length ? 'info' : c.upcoming ? 'info' : 'warning';
        const neg = l.op === '!=' || l.op === '!~', mtext = `${l.name}${l.op}"${l.value}"`;
        const partial = !neg && l.op === '=~' && !/^\d+(\|\d+)*$/.test(l.value) && c.id === 'dynamo-hex-ids'; // [0-9]+ still matches hex IDs with no letter
        const effect = neg ? `${mtext} stops excluding anything, so the series it was meant to leave out come back in`
          : partial ? `${mtext} matches only the IDs whose hex form has no letter, so ${q.kind === 'alert' ? 'this alert silently watches part of the fleet' : 'this drops part of the fleet without a sign'}`
            : `${mtext} selects nothing and ${q.kind === 'variable' ? 'this variable has no values' : BLANK[q.kind]}`;
        const msg = sev === 'error' ? `${c.release} ${c.what}. The scrape (${scrapeNames}) carries ${l.name} values like ${newNow.slice(0, 2).map(v => `"${v}"`).join(', ')} and none in the old form: ${effect}.`
          : sev === 'info' && oldNow.length ? `${c.release} ${c.what}. The scrape (${scrapeNames}) still carries the old form (${oldNow.slice(0, 2).map(v => `"${v}"`).join(', ')}), so this works today; once the emitters are upgraded, ${effect}.`
            : `${c.release} ${c.what}; once the emitters are upgraded, ${effect}${hasScrape ? ' (the scrapes given carry neither form)' : ' (give --scrape to see which form yours exports)'}.`;
        const to = c.rewrite(l.value), both = neg ? '!~' : '=~';
        const old = /^\d+(\|\d+)*$|^kv_dc_relay$/.test(l.value) ? l.value : null; // a literal old value can be OR-ed with the new one
        add({ ...base, metric: null, label: l.name, rule: 'label-value', severity: sev, message: msg,
          suggestion: to !== null ? `match the new form: ${l.name}${l.op}"${to}"${sev !== 'error' && old ? ` (while both run, ${l.name}${both}"${old}|${to}" covers both)` : ''}` : `rewrite the matcher for the new form of ${l.name}`,
          source: c.source });
      }
      // thresholds in the wrong unit
      for (const c of ex.comparisons) {
        if (c.scaled) continue;
        for (const m of c.metrics) {
          if (/_ratio$/i.test(m) && !NOT_UNIT_RATIO[m] && !c.summed && Math.abs(c.value) > 1) {
            const never = c.op === '>' || c.op === '>=' || c.op === '==';
            add({ ...base, metric: m, label: null, rule: 'ratio-threshold', severity: 'error',
              message: `${m} is a 0–1 ratio, compared ${c.op} ${fmt(c.value)}: a threshold written for percent ${never ? 'never holds, so this never fires' : 'always holds, so this always fires'}.`,
              suggestion: Math.abs(c.value) <= 100 ? `compare with ${fmt(c.value / 100)} (${fmt(c.value)}%)` : 'use a threshold between 0 and 1', source: m.startsWith('DCGM_') ? UNIT_BY_FROM.DCGM_FI_DEV_GPU_UTIL.source : null });
          }
          if (/_bytes$/i.test(m) && c.value > 1 && c.value < 1048576) {
            add({ ...base, metric: m, label: null, rule: 'ratio-threshold', severity: 'warning',
              message: `${m} is in bytes, compared ${c.op} ${fmt(c.value)}: that is under 1 MiB and looks like a threshold written in MiB.`,
              suggestion: `if ${fmt(c.value)} is MiB, compare with ${fmt(c.value * 1048576)}`, source: m.startsWith('DCGM_') ? UNIT_BY_FROM.DCGM_FI_DEV_FB_USED.source : null });
          }
        }
      }
    }
  }
  const order = s => SEVERITIES.indexOf(s);
  findings.sort((a, b) => (a.file === b.file ? 0 : loaded.findIndex(f => f.file === a.file) - loaded.findIndex(f => f.file === b.file)) || order(a.severity) - order(b.severity));
  const count = s => findings.filter(x => x.severity === s).length;
  return {
    summary: { files: loaded.length, queries: queryCount, metrics: metricsSeen.size, scrapes: sc.length, errors: count('error'), warnings: count('warning'), infos: count('info'), unchecked: unchecked.size },
    findings,
    files: loaded.map(f => ({ file: f.file, type: f.type, queries: f.queries.length, records: f.records.length })),
    scrapes: sc.map(s => ({ file: s.file, series: s.samples.size, families: s.families.size, prefixes: [...new Set([...s.names].map(prefixOf))].filter(p => !GENERIC.has(p)).sort() })),
    unchecked: [...unchecked].sort(),
  };
}

const TYPE_NAME = { grafana: 'Grafana dashboard', rules: 'Prometheus rules', prometheusrule: 'PrometheusRule' };

export function metricsLintText(r) {
  const L = [];
  const s = r.summary;
  L.push(`metrics-lint: ${s.files} file${s.files === 1 ? '' : 's'}, ${s.queries} queries, ${s.metrics} metrics; ${s.scrapes ? `checked against ${s.scrapes} scrape${s.scrapes === 1 ? '' : 's'}` : 'no --scrape given, so only the rename map is checked'}`);
  for (const f of r.files) {
    const fs = r.findings.filter(x => x.file === f.file);
    L.push('', `${f.file} (${f.type.split('+').map(t => TYPE_NAME[t] || t).join(' + ')}, ${f.queries} queries): ${fs.length ? `${fs.length} finding${fs.length === 1 ? '' : 's'}` : 'no findings'}`);
    for (const x of fs) {
      L.push(`  ${x.severity.toUpperCase().padEnd(7)} ${x.rule.padEnd(15)} ${x.where} · ${x.metric || `label ${x.label}`}`);
      L.push(`          ${x.message}`);
      L.push(`          fix: ${x.suggestion}`);
      L.push(`          expr: ${x.expr.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
      if (x.source) L.push(`          source: ${x.source}`);
    }
  }
  if (r.unchecked.length) L.push('', `not checked against a scrape (no scrape from their exporter): ${r.unchecked.slice(0, 12).join(', ')}${r.unchecked.length > 12 ? `, … (${r.unchecked.length})` : ''}`);
  L.push('', `${s.errors} error${s.errors === 1 ? '' : 's'}, ${s.warnings} warning${s.warnings === 1 ? '' : 's'}, ${s.infos} info`);
  return L.join('\n') + '\n';
}
