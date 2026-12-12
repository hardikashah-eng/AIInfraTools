// Plain sentences from the results of the queries a question became (ask.mjs). Every number in a sentence is a value
// from those results, so the answer and running the shown query agree. No store, no I/O: the hosted page bundles it.
//
// The sentences keep the query layer's rules: a window p99 is called a window p99 (never "the p99"), an exact request
// percentile says it is exact and from request records, missing data is said plainly, and a DRIVERS verdict is called
// correlation, not cause.

const isNum = v => typeof v === 'number' && Number.isFinite(v);
const sig = (v, d = 2) => (Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-US') : Math.abs(v) >= 10 ? String(+v.toFixed(1)) : String(+v.toFixed(d)));

// a value in its unit, the way a person writes it
export function fmtValue(v, unit) {
  if (!isNum(v)) return 'unknown';
  switch (unit) {
    case 's': return v < 0.1 ? `${Math.round(v * 1000)} ms` : `${sig(v)} s`;
    case 'ms': return `${sig(v)} ms`;
    case 'ratio': return `${Math.round(v * 100)}%`;
    case 'USD': return `$${v.toFixed(2)}`;
    case 'tokens': return `${Math.round(v).toLocaleString('en-US')} tokens`;
    case 'count': return Number.isInteger(v) ? v.toLocaleString('en-US') : sig(v, 1);
    case '°C': return `${sig(v, 1)} °C`;
    case 'W': return `${Math.round(v)} W`;
    case 'req/s': return `${sig(v, 1)} req/s`;
    case 'GB': return `${sig(v, 1)} GB`;
    default: return sig(v, 3);
  }
}
const pad = n => String(n).padStart(2, '0');
export const hm = t => { const d = new Date(t * 1000); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; };
export const stamp = t => { const d = new Date(t * 1000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${hm(t)} UTC`; };
const binText = s => ({ 60: 'minute', 300: '5 minutes', 900: '15 minutes', 3600: 'hour', 86400: 'day' }[s] || span(s));
export const span = s => (s % 86400 === 0 ? (s === 86400 ? '24 h' : `${s / 86400} days`) : s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);
const winText = s => (isNum(s) ? (s % 60 === 0 ? `${s / 60}-minute` : `${s}-second`) : '');
const list = xs => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const listOr = xs => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);
const plural = (n, one, many = one + 's') => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

// "the 24 h to 2026-12-01 03:00 UTC", from the run's window and clock
function windowText(plan, result) {
  const c = result && result.clock;
  if (plan.window && plan.window.since) return `the ${span(plan.window.since)} to ${c ? stamp(c.at) : 'the latest record'}`;
  if (plan.window && plan.window.between) return `the window ${stamp(plan.window.between[0])} to ${stamp(plan.window.between[1])}`;
  return c ? `the window to ${stamp(c.at)}` : 'the window';
}
const cap = s => (s ? s[0].toUpperCase() + s.slice(1) : s);
// what one result row is about: "pool chat-eu", "GPU neo-gpu-01/3", "model gpt-5"
function groupName(plan, row) {
  const keys = plan.groupKeys || [];
  if (!row || !keys.length) return '';
  if (keys.length === 2 && keys[0] === 'node' && keys[1] === 'gpu') return `GPU ${row.node}/${row.gpu}`;
  return `${keys.join('/')} ${keys.map(k => row[k] ?? '(none)').join('/')}`;
}
const groupValue = (plan, row) => ((plan.groupKeys || []).length === 2 && plan.groupKeys[0] === 'node' ? `${row.node}/${row.gpu}` : (plan.groupKeys || []).map(k => row[k] ?? '(none)').join('/'));
// the place a sentence is about: the scope, then the group, unless the group already names the place
function lead(plan, row) {
  const g = groupName(plan, row), inScope = (plan.groupKeys || []).some(k => (plan.scopeFields || []).includes(k));
  const parts = [...(plan.scopeText && !inScope ? [plan.scopeText] : []), ...(g ? [g] : [])];
  return parts.length ? `${/^(model|gateway) /.test(g) && !plan.scopeText ? 'For' : 'In'} ${parts.join(', ')}` : '';
}
const opener = (plan, row, r) => { const l = lead(plan, row); return `${l ? `${l}, over` : 'Over'} ${windowText(plan, r)}`; };
const nothing = (plan, r) => `There are no ${plan.metric.dataset} records with ${plan.metric.field}${plan.scopeText ? ` in ${plan.scopeText}` : ''} in ${windowText(plan, r)}, so there is nothing to report: that is missing data, not zero.`;

function valueSentences(plan, run, out) {
  const r = run.result, m = plan.metric, unit = m.unit;
  const rows = r.rows.filter(x => (x.windows ?? x.requests ?? x.faults ?? 1) !== 0);
  if (!rows.length) { out.push(nothing(plan, r)); return; }
  const where = plan.scopeText ? ` in ${plan.scopeText}` : '';
  if (m.kind === 'window-pct' || m.kind === 'exact') {
    const shown = rows.slice(0, 3);
    shown.forEach(row => {
      if (m.kind === 'window-pct') out.push(`${opener(plan, row, r)}, ${m.label} per ${winText(row.window_s) || 'serving'} window ranged from ${fmtValue(row.best_window, unit)} to ${fmtValue(row.worst_window, unit)} across ${plural(row.windows, 'window')}.`);
      else out.push(`${opener(plan, row, r)}, over ${plural(row.requests, 'request')}, ${m.label} was p50 ${fmtValue(row.p50, unit)}, p95 ${fmtValue(row.p95, unit)} and p99 ${fmtValue(row.p99, unit)} (exact, from request records).`);
    });
    if (m.kind === 'window-pct') out.push(`These are ${m.pctName} of each window from the serving engine, not a ${m.pctShort} over requests.`);
    if (rows.length > shown.length) out.push(`${rows.length - shown.length} more in the table.`);
    return;
  }
  const label = cap(m.label);
  if (m.kind === 'events') {
    const total = rows.reduce((a, x) => a + x.faults, 0), last = Math.max(...rows.map(x => x.last));
    const by = rows.length > 1 || plan.groupKeys.length ? `: ${list(rows.slice(0, 6).map(x => `${groupValue(plan, x)} ${x.faults}`))}${rows.length > 6 ? ` and ${rows.length - 6} more` : ''}` : '';
    out.push(`${plural(total, m.xid ? 'XID error' : 'GPU fault')}${m.xid ? '' : ' (hard or soft)'}${where} in ${windowText(plan, r)}${by}; the last at ${stamp(last)}.`);
    return;
  }
  if (rows.length === 1) {
    const row = rows[0];
    if (m.kind === 'gauge') out.push(`${opener(plan, row, r)}, ${m.label} averaged ${fmtValue(row.avg, unit)} and peaked at ${fmtValue(row.peak, unit)} across ${plural(row.windows, m.dataset === 'device' ? 'sample' : 'window')}.`);
    else out.push(`${opener(plan, row, r)}, ${m.label} came to ${fmtValue(row.total, unit)} over ${plural(row.windows, 'window')}.`);
    return;
  }
  const items = rows.slice(0, 6).map(x => (m.kind === 'gauge' ? `${groupValue(plan, x)} ${fmtValue(x.peak, unit)} (average ${fmtValue(x.avg, unit)})` : `${groupValue(plan, x)} ${fmtValue(x.total, unit)}`));
  const total = m.kind === 'sum' ? `${fmtValue(rows.reduce((a, x) => a + (x.total || 0), 0), unit)} in all; ` : '';
  out.push(`${label}${where} over ${windowText(plan, r)}, ${m.kind === 'gauge' ? 'peak' : 'total'} by ${plan.groupKeys.join('/')}: ${total}${list(items)}${rows.length > 6 ? ` and ${rows.length - 6} more` : ''}.`);
}

function exactSentences(plan, run, out) {
  const r = run.result, row = r.rows[0] || {}, unit = plan.metric.unit;
  if (!row.requests) { out.push(`There are no request records${plan.exactScopeText ? ` for ${plan.exactScopeText}` : ''} in ${windowText(plan, r)}, so there is no request-level percentile here.`); return; }
  out.push(`Over ${plural(row.requests, 'request')}${plan.exactScopeText ? ` in ${plan.exactScopeText}` : ''}, ${plan.metric.short} was p50 ${fmtValue(row.p50, unit)}, p95 ${fmtValue(row.p95, unit)} and p99 ${fmtValue(row.p99, unit)} (exact, from request records).`);
}

function trendSentences(plan, run, out) {
  const r = run.result, unit = plan.metric.unit;
  if (!r.rows.length) { out.push(`No ${plan.metric.dataset} records with ${plan.metric.field}${plan.scopeText ? ` in ${plan.scopeText}` : ''} in ${windowText(plan, r)}.`); return; }
  const groups = new Map();
  for (const row of r.rows) { const k = plan.groupBy ? row[plan.groupBy] : ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(row); }
  [...groups].slice(0, 3).forEach(([g, rows]) => {
    const pts = rows.filter(x => isNum(x.value)).sort((a, b) => a.time - b.time);
    if (!pts.length) return;
    const top = pts.reduce((a, b) => (b.value > a.value ? b : a));
    const l = lead(plan, plan.groupBy ? { [plan.groupBy]: g } : null);
    out.push(`${l ? `${l}, ` : ''}${plan.metric.label} (${plan.trendAgg} per ${binText(plan.bin)}) went from ${fmtValue(pts[0].value, unit)} at ${hm(pts[0].time)} to ${fmtValue(pts[pts.length - 1].value, unit)} at ${hm(pts[pts.length - 1].time)} UTC; the highest was ${fmtValue(top.value, unit)} at ${hm(top.time)}.`);
  });
}

function topSentences(plan, run, out) {
  const r = run.result, unit = plan.metric.unit;
  if (!r.rows.length) { out.push(`No ${plan.metric.dataset} records with ${plan.metric.field}${plan.scopeText ? ` in ${plan.scopeText}` : ''} in ${windowText(plan, r)}.`); return; }
  const items = r.rows.slice(0, 5).map(row => `${groupValue(plan, row)} ${fmtValue(row.value, unit)}`);
  out.push(`${cap(plan.topWord)} ${plan.metric.label} by ${plan.groupKeys.join('/')}${plan.scopeText ? ` in ${plan.scopeText}` : ''} over ${windowText(plan, r)}: ${list(items)}.`);
}

function episodeSentences(plan, run, out) {
  const r = run.result, unit = plan.metric.unit;
  const eps = r.rows.slice().sort((a, b) => (b.peakRatio ?? 0) - (a.peakRatio ?? 0));
  if (!eps.length) {
    out.push(`${plan.metric.label}${plan.scopeText ? ` in ${plan.scopeText}` : ''} did not degrade in ${windowText(plan, r)}: no window rose above its baseline + ${plan.threshold} × MAD.`);
    return;
  }
  eps.slice(0, 3).forEach(e => {
    const g = plan.groupBy ? ` in ${plan.groupBy} ${e[plan.groupBy]}` : plan.scopeText ? ` in ${plan.scopeText}` : '';
    out.push(`${cap(plan.metric.label)}${g} degraded ${hm(e.start)}–${hm(e.end)} UTC (${plural(e.windows, 'window')}, peak ${fmtValue(e.peak, unit)} at ${hm(e.peakAt)}${isNum(e.peakRatio) ? `, ${sig(e.peakRatio, 1)}× its ${fmtValue(e.baseline, unit)} baseline` : ''}).`);
  });
  if (eps.length > 3) out.push(`${eps.length - 3} more episode${eps.length - 3 === 1 ? '' : 's'} in the table.`);
}

const VERB = { 'moves with it': 'rose with it', 'moves against it': 'fell as it rose', weak: 'moved with it only weakly', 'no relation': 'showed no relation' };
const rhoText = r => `ρ ${r < 0 ? '−' : ''}${Math.abs(r).toFixed(2)}`;
const liftText = l => (!isNum(l) ? '' : l >= 0.9 && l <= 1.1 ? ', about the same in degraded windows' : l > 1 ? `, ${sig(l, 1)}× higher in degraded windows` : `, ${sig(l, 2)}× as high in degraded windows`);
function driverPhrases(plan, ds) {
  const name = d => plan.driverLabels[d.driver] || d.driver;
  const flat = ds.filter(d => d.reason === 'the metric did not change');
  if (flat.length && flat.length === ds.filter(d => d.n).length) return [`${plan.metric.label} did not change, so nothing moved with it`, ...(ds.some(d => !d.n) ? [`these records carry no ${ds.filter(d => !d.n).map(name).join(' or ')}`] : [])];
  const none = ds.filter(d => d.verdict === 'not enough data' && !d.n), few = ds.filter(d => d.verdict === 'not enough data' && d.n);
  const moved = ds.filter(d => d.verdict !== 'not enough data' && !d.constant), still = ds.filter(d => d.verdict !== 'not enough data' && d.constant);
  const out = moved.slice(0, 4).map(d => `${name(d)} ${VERB[d.verdict]} (${rhoText(d.rho)}${liftText(d.lift)})`);
  if (still.length) out.push(`${list(still.map(name))} did not change, so ${still.length === 1 ? 'it cannot' : 'they cannot'} explain it`);
  for (const d of few) out.push(d.reason === 'too few windows' ? `there are too few windows with ${name(d)} to tell (${d.n})` : `${name(d)} has values in ${d.reason === 'under half the windows' ? 'under half the windows' : 'too few windows'} to tell (${d.n})`);
  if (none.length) out.push(`these records carry no ${listOr(none.map(name))}, so ${none.length === 1 ? 'it' : 'they'} cannot be compared`);
  if (moved.length > 4) out.push(`${moved.length - 4} more ${moved.length - 4 === 1 ? 'field is' : 'fields are'} in the table`);
  return out;
}
function driverSentences(plan, run, episodes, out) {
  const r = run.result;
  if (!r.rows.length) { out.push('No windows to compare drivers on.'); return; }
  const groups = new Map();
  for (const row of r.rows) { const k = plan.groupBy ? row[plan.groupBy] : ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(row); }
  // the groups that degraded, sharpest episode first (as the episodes are told), at most three; all when none did
  const eps = (episodes ? episodes.result.rows : []).slice().sort((a, b) => (b.peakRatio ?? 0) - (a.peakRatio ?? 0));
  const degraded = [...new Set(eps.map(e => (plan.groupBy ? e[plan.groupBy] : '')))].filter(k => groups.has(k));
  const shown = (degraded.length ? degraded : [...groups.keys()]).slice(0, 3);
  for (const k of shown) {
    const ds = groups.get(k);
    const body = list(driverPhrases(plan, ds));
    out.push(plan.groupBy ? `In ${plan.groupBy} ${k}, ${body}.` : `${cap(body)}.`);
  }
  for (const x of plan.elsewhere || []) out.push(`${cap(x.label)} is in ${x.dataset} records, not in these ${plan.metric.dataset} windows, so it is not compared here.`);
  const next = plan.nextChecks && plan.nextChecks.length ? `; check ${list(plan.nextChecks)} next` : '';
  out.push(`This is correlation over one window, not proof of cause${next}.`);
}

// plan: what ask.mjs planned (metric, scopeText, groupBy, …); runs: [{ purpose, result | error }]
export function compose(plan, runs) {
  const out = [], by = p => runs.find(r => r.purpose === p && r.result);
  for (const r of runs) if (r.error) out.push(`The ${r.purpose} query failed: ${r.error}`);
  if (plan.intent === 'value' || plan.intent === 'compare') {
    const v = by('value');
    if (v) valueSentences(plan, v, out);
    const x = by('exact');
    if (x) exactSentences(plan, x, out);
  } else if (plan.intent === 'trend') { const t = by('trend'); if (t) trendSentences(plan, t, out); }
  else if (plan.intent === 'top') { const t = by('top'); if (t) topSentences(plan, t, out); }
  else if (plan.intent === 'degradation') {
    const e = by('episodes'), d = by('drivers');
    if (e) episodeSentences(plan, e, out);
    if (d) driverSentences(plan, d, e, out);
  }
  return out;
}

// Sentences for one query's result when no plan says what it means (a query a model wrote, llm.mjs): what it covered,
// how many rows, and the first rows' values in their units. Only values from the result; nothing is interpreted.
export function resultSentences(result, { rows: shown = 3, cols = 6 } = {}) {
  const out = [], n = result.rows.length;
  const where = `${result.stats.scanned.toLocaleString('en-US')} ${result.dataset} record(s)${result.clock ? ` up to ${stamp(result.clock.at)}` : ''}`;
  if (!n) out.push(`The query returned no rows from ${where}: nothing matched, which is not the same as zero.`);
  else out.push(`The query returned ${n.toLocaleString('en-US')} row${n === 1 ? '' : 's'} (${result.grain}) from ${where}${result.status === 'truncated' ? ', truncated' : ''}.`);
  const unitOf = Object.fromEntries(result.columns.map(c => [c.name, c]));
  const cell = (k, v) => {
    const c = unitOf[k] || {};
    if (c.time && isNum(v)) return stamp(v);
    if (isNum(v)) return c.unit ? fmtValue(v, c.unit) : sig(v, 3);
    if (v === null || v === undefined) return 'unknown';
    return typeof v === 'object' ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 80);
  };
  for (const [i, r] of result.rows.slice(0, shown).entries()) {
    const keys = result.columns.map(c => c.name).filter(k => Object.hasOwn(r, k)).slice(0, cols);
    out.push(`${n > 1 ? `Row ${i + 1}: ` : ''}${keys.map(k => `${k} ${cell(k, r[k])}`).join(', ')}.`);
  }
  if (n > shown) out.push(`… and ${(n - shown).toLocaleString('en-US')} more in the table.`);
  for (const w of result.warnings || []) out.push(`Note: ${w}.`);
  return out;
}
