// Plain-English questions about the fleet, answered by the query engine: no model, no API key, no network.
//
// ask() reads a question with a fixed vocabulary (metrics and their synonyms, places, times, "worst", "over time",
// "degrade", "related to" …), writes one or more queries in the query language, runs them on the same engine as
// `fleetops query run`, and answers in a few sentences built only from those results (answer.mjs). It always returns
// the queries it ran, so a person or an agent can read, rerun and refine them; what it didn't understand it lists,
// instead of dropping it. Names are never guessed: "EU" is matched against the regions, sites, pools, models and nodes
// the store actually holds, and when nothing matches it says so and runs nothing.
//
//   value        "what is the TTFT in EU"            best and worst window p99 per pool, and exact request percentiles
//   compare      "compare TTFT EU vs US", "by pool"  the same, grouped by what is compared
//   trend        "TTFT over time", "by hour"          the metric per time bin
//   top          "which pools have the worst TTFT"    ranked
//   degradation  "when did TTFT degrade", "is it related to concurrency or context length", "why is TTFT high"
//                DEGRADATIONS (episodes), then DRIVERS (which fields moved with it), and the series behind a chart
import { QueryError, checkTree, format, parse } from './parse.mjs';
import * as Catalog from './catalog.mjs';
import * as Engine from './engine.mjs';
import * as Saved from './saved.mjs';
import * as Answer from './answer.mjs';

// ---- vocabulary -------------------------------------------------------------------------------------------------
// kind: window-pct (a percentile per window: report best/worst windows, never a percentile of it), gauge (a level per
// window), sum (an amount per window), events (records to count), exact (one record per request: true percentiles)
const MET = (key, words, dataset, field, kind, label, unit, extra = {}) => Object.assign({ key, words, dataset, field, kind, label, unit }, extra);
export const METRICS = [
  MET('ttft', ['ttft', 'time to first token', 'time-to-first-token', 'first token latency', 'first-token latency', 'first token time'], 'serving', 'ttftP99', 'window-pct', 'TTFT p99', 's',
    { p50: 'ttftP50', exact: { dataset: 'request', field: 'ttft' }, short: 'TTFT' }),
  MET('tpot', ['tpot', 'time per output token', 'inter-token latency', 'inter token latency', 'itl', 'token latency', 'decode latency', 'decode speed'], 'serving', 'tpotP99', 'window-pct', 'TPOT p99', 's', { p50: 'tpotP50', short: 'TPOT' }),
  MET('wait', ['queue wait', 'queueing time', 'queuing time', 'queue time', 'wait time'], 'flow', 'waitP99', 'window-pct', 'queue wait p99', 's', { short: 'queue wait' }),
  MET('e2e', ['end to end latency', 'end-to-end latency', 'e2e latency', 'request latency', 'end to end', 'end-to-end', 'e2e', 'latency'], 'request', 'e2e', 'exact', 'end-to-end latency', 's', { short: 'end-to-end latency' }),
  MET('running', ['concurrent sessions', 'concurrent requests', 'concurrent users', 'concurrent', 'concurrency', 'running requests', 'in-flight requests', 'in flight requests', 'inflight requests', 'in-flight', 'inflight', 'running', 'batch size', 'sessions', 'parallel requests'],
    'serving', 'running', 'gauge', 'concurrent requests (running)', 'count'),
  MET('queued', ['queue depth', 'queued requests', 'queue length', 'waiting requests', 'queued', 'queue', 'queueing', 'queuing', 'backlog'], 'serving', 'queued', 'gauge', 'queued requests', 'count'),
  MET('isl', ['large context window', 'long context window', 'context window size', 'context window', 'context length', 'context size', 'large context', 'long context', 'large prompts', 'long prompts', 'large prompt', 'long prompt',
    'prompt length', 'prompt size', 'prompt tokens', 'input length', 'input tokens', 'input size', 'document length', 'long documents', 'long docs', 'isl', 'context', 'prompts', 'prompt'],
  'serving', 'islMean', 'gauge', 'mean prompt length (islMean)', 'tokens', { exact: { dataset: 'request', field: 'isl' } }),
  MET('osl', ['output length', 'output tokens', 'completion length', 'response length', 'generation length', 'osl'], 'serving', 'oslMean', 'gauge', 'mean output length (oslMean)', 'tokens'),
  MET('kv', ['kv cache usage', 'kv-cache usage', 'kv cache utilization', 'kv usage', 'kv cache', 'kv-cache', 'cache usage', 'kv'], 'serving', 'kvUsage', 'gauge', 'KV cache in use (kvUsage)', 'ratio'),
  MET('preemptions', ['preemptions', 'preemption', 'preempted'], 'serving', 'preemptions', 'gauge', 'preemptions', 'count'),
  MET('prefix', ['prefix cache hit rate', 'prefix cache hits', 'prefix cache hit', 'prefix cache', 'cache hit rate', 'cache hits', 'cache hit', 'cached share'], 'serving', 'cachedShare', 'gauge', 'share served from the prefix cache (cachedShare)', 'ratio'),
  MET('rate', ['request rate', 'requests per second', 'arrival rate', 'throughput', 'qps', 'rps', 'traffic', 'req/s'], 'serving', 'rate', 'gauge', 'request rate', 'req/s'),
  MET('temp', ['gpu temperature', 'gpu temp', 'temperature', 'temperatures', 'temp', 'hottest', 'hot'], 'device', 'tempC', 'gauge', 'GPU temperature', '°C'),
  MET('power', ['power draw', 'gpu power', 'power', 'watts'], 'device', 'powerW', 'gauge', 'GPU power', 'W'),
  MET('util', ['gpu utilization', 'gpu utilisation', 'utilization', 'utilisation', 'sm activity', 'sm active', 'gpu busy'], 'device', 'sm', 'gauge', 'SM activity', 'ratio'),
  MET('faults', ['xid errors', 'xid error', 'gpu faults', 'gpu fault', 'gpu errors', 'hardware errors', 'xids', 'xid', 'faults', 'fault'], 'log', 'code', 'events', 'GPU faults', 'count'),
  MET('spend', ['spend', 'spending', 'spent', 'cost', 'costs', 'dollars', 'money', 'bill'], 'gateway', 'spend', 'sum', 'gateway spend', 'USD'),
  MET('shed', ['shed requests', 'load shedding', 'dropped requests', 'rejected requests', 'shed', 'rejected', 'dropped'], 'flow', 'shed', 'sum', 'requests shed', 'count'),
];
const METRIC = Object.fromEntries(METRICS.map(m => [m.key, m]));

const AGG = { p50: ['p50', 'median', 'typical'], p95: ['p95', '95th percentile'], p99: ['p99', '99th percentile', 'tail'], avg: ['average', 'avg', 'mean'],
  max: ['worst', 'max', 'maximum', 'highest', 'peak', 'slowest', 'biggest', 'largest'], min: ['best', 'min', 'minimum', 'lowest', 'fastest', 'smallest'], count: ['how many', 'number of', 'count'], sum: ['total', 'sum'] };
const INTENT = {
  degradation: ['got worse', 'get worse', 'gets worse', 'getting worse', 'go up', 'went up', 'slowed down', 'slow down', 'degraded', 'degrades', 'degrade', 'degrading', 'degradation', 'degradations', 'spike', 'spikes', 'spiked', 'spiking',
    'regressed', 'regress', 'regression', 'regressions', 'slowdown', 'slowdowns', 'jumped', 'jump', 'anomaly', 'anomalies', 'anomalous', 'worsen', 'worsened', 'surge', 'surged'],
  why: ['related to', 'related', 'relate to', 'relates to', 'relation to', 'relationship', 'correlated', 'correlate', 'correlates', 'correlation', 'because of', 'because', 'caused by', 'cause', 'causes', 'caused', 'causing',
    'driven by', 'drives', 'driving', 'drivers', 'due to', 'explain', 'explains', 'reason', 'reasons', 'linked to', 'linked', 'associated with', 'contributes', 'contributing', 'responsible', 'behind', 'why'],
  trend: ['over time', 'trend', 'trends', 'timeline', 'time series', 'history', 'hourly', 'daily', 'by hour', 'per hour', 'by day', 'per day', 'by minute', 'per minute', 'each hour', 'each day'],
  compare: ['compare', 'compared to', 'compared with', 'comparison', 'versus', 'vs', 'vs.', 'difference between'],
  top: ['which', 'top', 'rank', 'ranking', 'ranked', 'leaderboard'],
};
const GROUP_WORDS = { pool: ['pool', 'pools'], region: ['region', 'regions'], site: ['site', 'sites'], model: ['model', 'models'], node: ['node', 'nodes', 'host', 'hosts', 'server', 'servers'], gpu: ['gpu', 'gpus'] };
const GROUP_CUES = ['by', 'per', 'each', 'every', 'across', 'for each', 'for every', 'broken down by', 'split by', 'grouped by'];
const SCOPE_CUES = ['in', 'for', 'at', 'on', 'from', 'within', 'inside', 'of'];
// region words a person uses, and how region values are commonly spelled (eu-west-1, europe-west4, ap-south-1, …)
const ALIAS = { eu: ['eu', 'europe'], europe: ['eu', 'europe'], european: ['eu', 'europe'], emea: ['eu', 'europe', 'emea'], us: ['us'], usa: ['us'], america: ['us', 'america'], american: ['us'],
  apac: ['ap', 'apac', 'asia'], asia: ['ap', 'asia'], asian: ['ap', 'asia'] };
const STOP = new Set(('what whats what\'s is are was were be been being the a an and or but if whether to with me my i we our ours you your it its it\'s this that these those there their here ' +
  'how does do did has have had can could would should will shall please show tell give get find identify list display see look looking looks help understand know ' +
  'when where who whom whose time times moment moments period periods during while currently current now right value values level levels metric metrics about any all some much many ' +
  'than then so as like doing going happen happened happens happening been up high higher low lower bad badly good well slow slower fast faster overall whole entire fleet ' +
  'i\'m im let lets let\'s just also too very really quite more most less least last past previous recent recently today yesterday since hours hour days day minutes minute weeks week ' +
  'happening seeing see seen measure measured looks is? data number numbers stats statistics status state was it there going on into out over under after before ' +
  'gateway llm request requests serving inference engine engines vllm sglang').split(/\s+/));

// longest phrase first, over the whole vocabulary
const PHRASES = [];
const addP = (text, type, value) => PHRASES.push({ toks: text.split(' '), type, value });
for (const m of METRICS) for (const w of m.words) addP(w, 'metric', m.key);
for (const [k, ws] of Object.entries(AGG)) for (const w of ws) addP(w, 'agg', k);
for (const [k, ws] of Object.entries(INTENT)) for (const w of ws) addP(w, 'intent', k);
for (const [k, ws] of Object.entries(GROUP_WORDS)) for (const w of ws) addP(w, 'entity', k);
for (const w of GROUP_CUES) addP(w, 'groupcue', w);
for (const w of SCOPE_CUES) addP(w, 'scopecue', w);
PHRASES.sort((a, b) => b.toks.length - a.toks.length);

export const EXAMPLES = ['What is the TTFT in EU?', 'When did TTFT degrade, and was it concurrency or context length?', 'Which pools have the worst TTFT?', 'TTFT over time by pool',
  'Compare TTFT in EU vs US', 'How many GPU faults in the last 24 hours?', 'Hottest GPUs', 'Gateway spend by model'];

const UNIT = { m: 60, min: 60, mins: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400, w: 604800, week: 604800, weeks: 604800 };

// ---- reading the question -------------------------------------------------------------------------------------
function readTime(text, notes) {
  let t = text, time = null;
  const take = (re, f) => { if (time) return; const m = new RegExp(re.source, 'i').exec(t); if (m) { time = f(m.map(x => (typeof x === 'string' ? x.toLowerCase() : x))); t = t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length); } };
  take(/\b(?:in|over|during|for|within)?\s*(?:the\s+)?(?:last|past|previous|recent)\s+(\d+(?:\.\d+)?)?\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|[mhdw])\b/, m => ({ since: Math.round((m[1] ? +m[1] : 1) * UNIT[m[2]]), text: m[0].trim() }));
  take(/\b(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|[mhdw])\s+(?:ago|back)\b/, m => ({ since: Math.round(+m[1] * UNIT[m[2]]), text: m[0].trim() }));
  take(/\b(?:in|over|for)\s+(?:the\s+)?(\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?|[hdw])\b/, m => ({ since: Math.round(+m[1] * UNIT[m[2]]), text: m[0].trim() }));
  take(/\bsince\s+(\d{4}-\d{2}-\d{2})(?:[t ](\d{2}:\d{2})(:\d{2})?z?)?/, m => ({ since_iso: `${m[1]}T${m[2] ?? '00:00'}${m[3] ?? ':00'}Z`, text: m[0] }));
  take(/\byesterday\b/, () => ({ day: -1, text: 'yesterday' }));
  take(/\btoday\b/, () => ({ day: 0, text: 'today' }));
  if (time && time.since !== undefined && !(time.since > 0 && time.since <= 400 * 86400)) { notes.push(`"${time.text}" is outside what a query covers (up to 400 days): using the last 24 h`); time = null; }
  // a time of day with seconds (since 2026-12-01 02:00:30) once read as 02:00:30:00, no time at all, and the answer
  // silently covered the last 24 h; a date and time that still does not parse says so instead
  if (time && time.since_iso !== undefined && !Number.isFinite(Date.parse(time.since_iso))) { notes.push(`"${time.text.trim()}" is not a date and time this reads (YYYY-MM-DD, optionally THH:MM or THH:MM:SS, UTC): using the last 24 h`); time = null; }
  return { rest: t, time };
}

function tokenize(question) {
  // keep letters, digits and the characters names use (eu-west-1, chat-70b, sd-gpu-01/0, llama-3.3); the rest is space
  const raw = String(question).replace(/[“”"'‘’`]/g, ' ').replace(/[?!,;()[\]{}<>]/g, ' ');
  return raw.split(/\s+/).map(w => w.replace(/^[.:/-]+|[.:/-]+$/g, '')).filter(Boolean);
}

// → [{ type, value, text, i, orig }] with unmatched words as { type: 'word' }
function lex(question) {
  const origToks = tokenize(question), toks = origToks.map(w => w.toLowerCase());
  const out = [];
  for (let i = 0; i < toks.length;) {
    const p = PHRASES.find(ph => ph.toks.every((w, j) => toks[i + j] === w));
    if (p) { out.push({ type: p.type, value: p.value, text: p.toks.join(' '), orig: origToks.slice(i, i + p.toks.length).join(' '), i }); i += p.toks.length; continue; }
    out.push({ type: 'word', text: toks[i], orig: origToks[i], i });
    i++;
  }
  return out;
}

// ---- the store's names ----------------------------------------------------------------------------------------
const SCOPE_FIELDS = { serving: ['region', 'site', 'pool', 'model'], request: ['pool', 'node', 'replica'], device: ['site', 'node', 'gpu', 'sku'], gateway: ['model', 'gateway'], flow: ['pool', 'priority'], log: ['node', 'gpu', 'code'], inventory: ['region', 'site', 'node', 'sku'] };
const ENTITY = { serving: 'pool', request: 'pool', device: ['node', 'gpu'], gateway: 'model', flow: 'pool', log: 'node' };

function distinctValues(store, ds, field, opts, cache) {
  const k = `${ds}\u0000${field}`;
  if (cache.has(k)) return cache.get(k);
  let vals = [];
  try {
    const r = Engine.run(store, { from: ds, stages: [{ since: 400 * 86400 }, { summarize: { aggs: [{ name: 'n', fn: 'count' }], by: [{ name: 'v', expr: { field } }] } }] }, { at: opts.at, maxRows: 10000 });
    vals = r.rows.map(x => x.v).filter(v => v !== null && v !== undefined && typeof v !== 'object').map(String);
  } catch { vals = []; }
  cache.set(k, vals);
  return vals;
}
const partsOf = v => v.toLowerCase().split(/[-_./\s]+/).filter(Boolean);
function matchValues(word, vals, alias) {
  const w = word.toLowerCase();
  if (alias) return vals.filter(v => { const l = v.toLowerCase(), ps = partsOf(v); return alias.some(a => l === a || l.startsWith(a + '-') || l.startsWith(a + '_') || ps[0] === a); });
  const exact = vals.filter(v => v.toLowerCase() === w);
  if (exact.length) return exact;
  return vals.filter(v => partsOf(v).includes(w) || (w.length >= 3 && partsOf(v).some(p => p === w)));
}

// ---- building the queries -------------------------------------------------------------------------------------
const lit = v => ({ lit: v });
const fieldE = f => ({ field: f });
function whereOf(scope) {
  const conds = scope.map(s => (s.values.length === 1 ? { op: '=', args: [fieldE(s.field), lit(s.values[0])] } : { op: 'in', args: [fieldE(s.field), ...s.values.map(lit)] }));
  return conds.reduce((a, b) => (a ? { op: 'and', args: [a, b] } : b), null);
}
function timeStages(time, clock) {
  if (!time) return [{ since: 86400 }];
  if (time.since !== undefined) return [{ since: time.since }];
  if (time.since_iso) { const f = Date.parse(time.since_iso) / 1000; if (Number.isFinite(f) && clock != null && clock + 1 > f) return [{ between: [f, clock + 1] }]; return [{ since: 86400 }]; }
  if (time.day !== undefined && clock != null) { const d0 = Math.floor(clock / 86400) * 86400 + time.day * 86400; return [{ between: [d0, time.day === 0 ? clock + 1 : d0 + 86400] }]; }
  return [{ since: 86400 }];
}
const agg = (name, fn, f) => (f === undefined ? { name, fn } : { name, fn, arg: fieldE(f) });
const by = names => names.map(n => (typeof n === 'string' ? { name: n, expr: fieldE(n) } : n));
function tree(ds, stages) { return checkTree({ version: 1, from: ds, stages }); }
// faults: hard and soft log lines; "XID" in the question narrows it to XID codes
const eventsWhere = m => (m.xid ? { fn: 'contains', args: [fieldE('code'), lit('XID')] } : { op: 'in', args: [fieldE('severity'), lit('hard'), lit('soft')] });

const DEFAULT_DRIVERS = { serving: ['running', 'queued', 'islMean', 'kvUsage', 'rate', 'preemptions', 'cachedShare', 'oslMean'], gateway: ['rate', 'failRate', 'cachedShare'], flow: ['arrivals', 'saturation', 'shed'], device: ['powerW', 'sm', 'tempC'] };
const SERIES = new Set(['serving', 'gateway', 'flow', 'device']);

function suggestions(question) {
  const words = new Set(tokenize(question).map(w => w.toLowerCase()).filter(w => !STOP.has(w)));
  const scored = Saved.listSaved().map(s => ({ name: s.name, description: s.description, score: [...words].filter(w => `${s.name.replace(/_/g, ' ')} ${s.description}`.toLowerCase().includes(w)).length }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return { saved: scored.slice(0, 3).map(({ name, description }) => ({ name, description })), questions: EXAMPLES.slice(0, 3) };
}

// ---- ask ---------------------------------------------------------------------------------------------------------
// store: a DataStore (or the scoped view of one); opts: { at, maxRows }
// → { question, intent, interpretation, unknown, notes, runs: [{ purpose, query, tree, result | error }], query, tree, answer, chart?, unsupported?, suggestions? }
export function ask(store, question, opts = {}) {
  if (typeof question !== 'string' || !question.trim()) throw new QueryError('ask needs a question, e.g. "What is the TTFT in EU?"');
  if (question.length > 500) throw new QueryError('a question is at most 500 characters');
  const notes = [], interpretation = [], unknown = [], cache = new Map();
  const out = { question, intent: null, interpretation, unknown, notes, runs: [], query: null, tree: null, answer: [] };
  // the time phrase comes out first; the rest keeps its spelling (for names, and "US" the region vs "us")
  const { rest, time } = readTime(question, notes);
  const lexed = lex(rest);
  const metrics = [], aggs = [], intents = new Set(), entities = [];
  let groupField = null, topN = null, xidOnly = false;
  for (let j = 0; j < lexed.length; j++) {
    const x = lexed[j];
    if (x.type === 'metric') { if (!metrics.includes(x.value)) metrics.push(x.value); if (x.text === 'hottest') aggs.push('max'); if (x.value === 'faults' && x.text.includes('xid')) xidOnly = true; }
    else if (x.type === 'agg') aggs.push(x.value);
    else if (x.type === 'intent') intents.add(x.value);
    else if (x.type === 'groupcue') { const n = lexed[j + 1]; if (n && n.type === 'entity') { groupField = n.value; j++; } }
    else if (x.type === 'entity') entities.push({ field: x.value, j });
    else if (x.type === 'word' && /^\d+$/.test(x.text) && lexed[j - 1] && lexed[j - 1].type === 'intent' && lexed[j - 1].value === 'top') topN = Math.min(100, +x.text);
  }
  if (!metrics.length) {
    // "hottest GPUs" style questions name a metric through an adjective; anything else is not something to measure
    out.unsupported = true;
    out.intent = 'none';
    for (const x of lexed) if (x.type === 'word' && !STOP.has(x.text) && !/^\d+$/.test(x.text)) unknown.push(x.orig);
    interpretation.push('No measurement in the question that I know (TTFT, TPOT, latency, queue, concurrency, prompt length, KV cache, GPU temperature or power, faults, spend, shed…).');
    out.suggestions = suggestions(question);
    out.answer = ['I could not tell what to measure. Try one of the example questions, or a saved query.'];
    return out;
  }
  const primary = METRIC[metrics[0]], others = metrics.slice(1).map(k => METRIC[k]);
  let intent = intents.has('degradation') || intents.has('why') ? 'degradation' : intents.has('trend') ? 'trend' : intents.has('compare') ? 'compare' : intents.has('top') ? 'top' : 'value';
  if (intent === 'degradation' && !SERIES.has(primary.dataset)) { notes.push(`${primary.label} comes from ${primary.dataset} records, one per ${primary.dataset === 'request' ? 'request' : 'event'}, not a series of windows: showing its value instead of degradations`); intent = 'value'; }
  if (intent === 'value' && (aggs.includes('max') || aggs.includes('min')) && (entities.length || groupField)) intent = 'top';

  // the metric field: a p50 field when asked for a median and there is one
  const m = Object.assign({}, primary);
  if (m.kind === 'window-pct') {
    const wantP50 = aggs.includes('p50') && m.p50;
    if (wantP50) { m.field = m.p50; m.label = m.label.replace('p99', 'p50'); }
    m.pctName = wantP50 ? 'p50s' : 'p99s'; m.pctShort = wantP50 ? 'p50' : 'p99';
    if (aggs.includes('avg') || aggs.includes('p95')) notes.push(`an ${aggs.includes('avg') ? 'average' : 'p95'} of per-window percentiles is not a percentile of requests, so ${m.short} is shown as the best and worst windows${m.exact ? ' and, where there are request records, exact request percentiles' : ''}`);
  }
  if (m.kind === 'events' && xidOnly) { m.xid = true; m.label = 'XID errors'; }
  interpretation.push(`Measure: ${m.label} (${m.dataset}.${m.field})${m.kind === 'window-pct' ? ', a percentile per serving window' : m.kind === 'exact' ? ', one value per request' : ''}.`);

  // the clock and the window
  const selectedRange = opts.scope && opts.scope.from != null;
  const clock = selectedRange ? opts.scope.to : opts.at != null ? opts.at : Catalog.latestT(store, m.dataset);
  const tStages = selectedRange ? [{ between: [opts.scope.from, opts.scope.to] }] : timeStages(time, clock);
  out.window = tStages[0];
  interpretation.push(selectedRange ? `When: selected range ${Answer.stamp(opts.scope.from)} to ${Answer.stamp(opts.scope.to)} (UTC; overrides the question time).` : time ? `When: ${time.text} (${tStages[0].since ? `the ${Answer.span(tStages[0].since)} up to the latest ${m.dataset} record` : `${Answer.stamp(tStages[0].between[0])} to ${Answer.stamp(tStages[0].between[1])}`}).`
    : `When: the last 24 h up to the latest ${m.dataset} record${clock != null ? ` (${Answer.stamp(clock)})` : ''}, since the question named no time.`);
  if (opts.scope) interpretation.push(`Data scope: ${Object.entries(opts.scope).filter(([k]) => k !== "from" && k !== "to").map(([k,v]) => k + " = " + v).join(", ") || "all visible entities"}; applied before aggregation.`);
  if (clock == null) {
    out.intent = intent;
    out.unsupported = true;
    out.answer = [`There are no ${m.dataset} records in this store, so ${m.label} cannot be answered here (see fleetops query schema): that is missing data, not zero.`];
    return out;
  }

  // places: every word not understood so far is tried against the store's names, field by field
  const scope = [], scopeFields = SCOPE_FIELDS[m.dataset] || [];
  const failed = [];
  for (let j = 0; j < lexed.length; j++) {
    const x = lexed[j];
    if (x.type !== 'word') continue;
    const w = x.text, prev = lexed[j - 1], next = lexed[j + 1];
    if (/^\d+$/.test(w) && prev && prev.type === 'intent' && prev.value === 'top') continue;
    const isUpperUS = w === 'us' && x.orig === 'US';
    const cued = (prev && (prev.type === 'scopecue' || prev.type === 'entity' || (prev.type === 'intent' && prev.value === 'compare'))) || (next && next.type === 'entity');
    const alias = Object.hasOwn(ALIAS, w) && (w !== 'us' || isUpperUS || cued) ? ALIAS[w] : null;
    if ((STOP.has(w) || Object.hasOwn(ALIAS, w)) && !alias) continue;   // "show us …": not a place
    // the field the question names next to it ("pool chat-eu", "eu region") goes first
    const named = [prev, next].find(y => y && y.type === 'entity');
    const fields = named && scopeFields.includes(named.value) ? [named.value, ...scopeFields.filter(f => f !== named.value)] : scopeFields;
    let hit = null;
    for (const f of fields) {
      const vals = distinctValues(store, m.dataset, f, opts, cache);
      if (!vals.length) continue;
      const found = matchValues(w, vals, alias);
      if (found.length) { hit = { field: f, values: found, word: x.orig }; break; }
    }
    if (hit) {
      const same = scope.find(s => s.field === hit.field);
      if (same) { for (const v of hit.values) if (!same.values.includes(v)) same.values.push(v); same.words.push(hit.word); }
      else scope.push({ field: hit.field, values: hit.values.slice(), words: [hit.word] });
      if (hit.values.length > 1) interpretation.push(`"${hit.word}" matched ${hit.values.length} ${hit.field}s: ${hit.values.join(', ')} (all included).`);
    } else if (alias || cued || /[\d_-]/.test(w)) failed.push({ word: x.orig, alias: !!alias });
    else unknown.push(x.orig);
  }
  if (failed.length) {
    const lists = scopeFields.map(f => [f, distinctValues(store, m.dataset, f, opts, cache)]).filter(([, v]) => v.length);
    const known = lists.map(([f, v]) => `${f}s: ${v.slice(0, 12).join(', ')}${v.length > 12 ? ', …' : ''}`).join('; ');
    const words = failed.map(f => `'${f.word}'`).join(', ');
    out.intent = intent;
    out.unsupported = true;
    interpretation.push(`Where: nothing in ${m.dataset} records matches ${words}.`);
    out.answer = [`There is no ${scopeFields.slice(0, 2).join(' or ')}${scopeFields.length > 2 ? ` (or ${scopeFields.slice(2).join(', ')})` : ''} matching ${words} in this store's ${m.dataset} records${known ? `; ${known}` : `, and ${m.dataset} records here carry no ${scopeFields.join(', ')}`}. Nothing was run.`];
    return out;
  }
  for (const s of scope) interpretation.push(`Where: ${s.field} ${s.values.length === 1 ? s.values[0] : `in ${s.values.join(', ')}`}${s.words.some(w => w.toLowerCase() !== s.values[0].toLowerCase()) ? ` (from "${s.words.join('", "')}")` : ''}.`);
  const scopeText = scope.map(s => (s.field === 'region' || s.field === 'site' ? s.values.join(' and ') : `${s.field} ${s.values.join(', ')}`)).join(', ');

  // grouping
  const entityDefault = ENTITY[m.dataset];
  let groupKeys;
  if (groupField) groupKeys = groupField === 'gpu' && m.dataset === 'device' ? ['node', 'gpu'] : [groupField];
  else if (intent === 'compare' && scope.length) groupKeys = [scope[scope.length - 1].field];
  else if (intent === 'top' && entities.length) groupKeys = entities[0].field === 'gpu' && m.dataset === 'device' ? ['node', 'gpu'] : [entities[0].field];
  else groupKeys = [].concat(entityDefault || []);
  const knownFields = new Set([...Object.keys(Catalog.dataset(m.dataset).fields), ...scopeFields]);
  const badGroup = groupKeys.find(k => !knownFields.has(k));
  if (badGroup) { notes.push(`${m.dataset} records have no ${badGroup}: grouped by ${[].concat(entityDefault || []).join(', ') || 'nothing'} instead`); groupKeys = [].concat(entityDefault || []); }
  if (groupKeys.length) interpretation.push(`Grouped by ${groupKeys.join(', ')}.`);

  const where = whereOf(scope);
  const base = [...tStages, ...(where ? [{ where }] : [])];
  const plan = { intent, metric: m, scopeText, scopeFields: scope.map(s => s.field), groupBy: groupKeys.length === 1 ? groupKeys[0] : null, groupKeys, window: tStages[0].since ? { since: tStages[0].since } : { between: tStages[0].between }, threshold: 3, driverLabels: {} };
  for (const x of METRICS) if (x.dataset === m.dataset) plan.driverLabels[x.field] = x.label;
  const runs = [];
  // the tree each run carries is exactly the one its text parses to, so either can be rerun
  const add = (purpose, t) => { const text = format(t); runs.push({ purpose, tree: parse(text), query: text }); };

  if (intent === 'value' || intent === 'compare') {
    let stages;
    if (m.kind === 'window-pct') stages = [{ summarize: { aggs: [agg('windows', 'count', m.field), agg('best_window', 'min', m.field), agg('worst_window', 'max', m.field), agg('window_s', 'max', 'windowS'), agg('last', 'max', 't')], by: by(groupKeys) } }, { sort: [{ field: 'worst_window', desc: true }] }];
    else if (m.kind === 'gauge') stages = [{ summarize: { aggs: [agg('windows', 'count', m.field), agg('avg', 'avg', m.field), agg('peak', 'max', m.field), agg('low', 'min', m.field)], by: by(groupKeys) } }, { sort: [{ field: 'peak', desc: true }] }];
    else if (m.kind === 'sum') stages = [{ summarize: { aggs: [agg('total', 'sum', m.field), agg('windows', 'count', m.field)], by: by(groupKeys) } }, { sort: [{ field: 'total', desc: true }] }];
    else if (m.kind === 'events') stages = [{ where: eventsWhere(m) }, { summarize: { aggs: [agg('faults', 'count'), agg('last', 'max', 't')], by: by(groupKeys) } }, { sort: [{ field: 'faults', desc: true }] }];
    else stages = [{ summarize: { aggs: [agg('requests', 'count', m.field), agg('p50', 'p50', m.field), agg('p95', 'p95', m.field), agg('p99', 'p99', m.field)], by: by(groupKeys) } }, { sort: [{ field: 'p99', desc: true }] }];
    add('value', tree(m.dataset, [...base, ...stages]));
    // exact request percentiles for a window-percentile metric, in the same place
    if (m.exact && m.kind === 'window-pct' && plan.groupBy && plan.groupBy !== 'pool') notes.push(`exact request percentiles are left out when grouping by ${plan.groupBy}: request records carry their pool, not their ${plan.groupBy}`);
    else if (m.exact && m.kind === 'window-pct' && Catalog.latestT(store, m.exact.dataset) != null) {
      let pools = null;
      if (scope.length) {
        if (scope.length === 1 && scope[0].field === 'pool') pools = scope[0].values;
        else {
          const r = Engine.run(store, tree(m.dataset, [...base, { summarize: { aggs: [agg('n', 'count')], by: by(['pool']) } }]), { at: opts.at, scope: opts.scope, maxScan: opts.maxScan, deadlineMs: opts.deadlineMs });
          pools = r.rows.map(x => x.pool).filter(p => p !== null && p !== undefined).map(String);
        }
      }
      if (!pools || pools.length) {
        const w = pools ? whereOf([{ field: 'pool', values: pools }]) : null;
        const reqClock = opts.at != null ? opts.at : Catalog.latestT(store, m.exact.dataset);
        add('exact', tree(m.exact.dataset, [...(selectedRange ? tStages : timeStages(time, reqClock)), ...(w ? [{ where: w }] : []), { summarize: { aggs: [agg('requests', 'count', m.exact.field), agg('p50', 'p50', m.exact.field), agg('p95', 'p95', m.exact.field), agg('p99', 'p99', m.exact.field)], by: [] } }]));
        plan.exactScopeText = pools ? `pool${pools.length === 1 ? '' : 's'} ${pools.join(', ')}` : '';
        interpretation.push(`Also: exact ${m.short} percentiles from request records${pools ? ` in ${plan.exactScopeText}${scope.some(s => s.field !== 'pool') ? ` (the pools serving in ${scopeText})` : ''}` : ''}.`);
      }
    }
  } else if (intent === 'trend') {
    const W = tStages[0].since || (tStages[0].between[1] - tStages[0].between[0]);
    const q = question.toLowerCase();
    const bin = /\b(by|per|each) day\b|\bdaily\b/.test(q) ? 86400 : /\b(by|per|each) hour\b|\bhourly\b/.test(q) ? 3600 : /\b(by|per|each) minute\b/.test(q) ? 300 : W <= 3 * 3600 ? 300 : W <= 12 * 3600 ? 900 : W <= 2 * 86400 ? 3600 : 86400;
    const fn = m.kind === 'window-pct' ? 'max' : m.kind === 'sum' ? 'sum' : m.kind === 'events' ? 'count' : m.kind === 'exact' ? 'p99' : (aggs.includes('max') ? 'max' : 'avg');
    plan.bin = bin; plan.trendAgg = { max: m.kind === 'window-pct' ? 'worst window' : 'peak', sum: 'total', count: 'count', p99: 'exact p99', avg: 'average' }[fn];
    const keys = groupField ? groupKeys : [];
    plan.groupBy = keys.length === 1 ? keys[0] : null;
    const pre = m.kind === 'events' ? [{ where: eventsWhere(m) }] : [];
    add('trend', tree(m.dataset, [...base, ...pre, { summarize: { aggs: [fn === 'count' ? agg('value', 'count') : agg('value', fn, m.field)], by: [{ name: 'time', expr: { fn: 'bin', args: [fieldE('t'), lit(bin)] } }, ...by(keys)] } }, { sort: [...keys.map(k => ({ field: k })), { field: 'time' }] }]));
    interpretation.push(`Shape: ${plan.trendAgg} ${m.label} per ${Answer.span(bin)} bin${keys.length ? ` for each ${keys.join(', ')}` : ''}.`);
    out.chart = { kind: 'trend', run: 0, x: 'time', y: 'value', group: plan.groupBy, label: m.label, unit: m.unit };
  } else if (intent === 'top') {
    const best = aggs.includes('min') && !aggs.includes('max');
    const fn = m.kind === 'window-pct' ? (best ? 'min' : 'max') : m.kind === 'sum' ? 'sum' : m.kind === 'events' ? 'count' : m.kind === 'exact' ? 'p99' : (best ? 'min' : 'max');
    const pre = m.kind === 'events' ? [{ where: eventsWhere(m) }] : [];
    plan.topWord = m.kind === 'sum' ? 'most' : m.unit === 's' ? (best ? 'best' : 'worst') : best ? 'lowest' : 'highest';
    add('top', tree(m.dataset, [...base, ...pre, { summarize: { aggs: [fn === 'count' ? agg('value', 'count') : agg('value', fn, m.field)], by: by(groupKeys) } }, { sort: [{ field: 'value', desc: !best }] }, { limit: topN || 10 }]));
    interpretation.push(`Ranked: ${plan.topWord} ${m.label} per ${groupKeys.join('/')}, top ${topN || 10}.`);
  } else {
    // degradation and why: the episodes, then the drivers, then the series behind a chart
    const key = groupKeys.length === 1 ? groupKeys[0] : groupKeys[0];
    plan.groupBy = key || null;
    const asked = others.filter(o => o.dataset === m.dataset && o.field !== m.field);
    plan.elsewhere = others.filter(o => o.dataset !== m.dataset).map(o => ({ label: o.label, dataset: o.dataset }));
    for (const o of plan.elsewhere) notes.push(`${o.label} lives in ${o.dataset} records and ${m.label} in ${m.dataset} records: DRIVERS compares fields of one series, so it is not included`);
    let driverFields = asked.map(o => o.field);
    // the usual suspects that this store's records actually carry in the window
    const cands = (DEFAULT_DRIVERS[m.dataset] || []).filter(f => f !== m.field);
    const probe = cands.length ? Engine.run(store, tree(m.dataset, [...base, { summarize: { aggs: cands.map((f, i) => agg(`c${i}`, 'count', f)), by: [] } }]), { at: opts.at }) : { rows: [] };
    const carried = cands.filter((f, i) => (probe.rows[0] || {})[`c${i}`] > 0);
    if (!driverFields.length) {
      driverFields = carried;
      interpretation.push(`Candidates: the question named none, so every field these records carry that commonly drives ${m.short || m.label}: ${driverFields.join(', ') || 'none'}.`);
    } else interpretation.push(`Candidates: ${asked.map(o => `${o.label}`).join(' and ')}.`);
    plan.nextChecks = carried.filter(f => !driverFields.includes(f) && ['queued', 'kvUsage', 'preemptions', 'rate'].includes(f)).slice(0, 2);
    add('episodes', tree(m.dataset, [...base, { degradations: Object.assign({ metric: m.field }, key ? { by: key } : {}) }, { sort: [{ field: 'start' }] }]));
    if (driverFields.length) add('drivers', tree(m.dataset, [...base, { drivers: Object.assign({ metric: m.field, from: driverFields }, key ? { by: key } : {}) }]));
    interpretation.push(`Looking for: when ${m.label} rose above its baseline (DEGRADATIONS), then ${driverFields.length ? `which of ${driverFields.join(', ')} moved with it (DRIVERS)` : 'nothing to compare it with'}.`);
    plan.driverFields = driverFields;
  }

  // run them
  const runOpts = { at: opts.at, maxRows: opts.maxRows, maxScan: opts.maxScan, deadlineMs: opts.deadlineMs, scope: opts.scope };
  for (const r of runs) {
    try { r.result = Engine.run(store, r.tree, runOpts); } catch (e) { if (!(e instanceof QueryError)) throw e; r.error = e.reason || e.message; }
  }

  // the series behind the degradation chart: the group with the sharpest episode, its metric and the driver that moved most
  if (intent === 'degradation') {
    const eps = runs.find(r => r.purpose === 'episodes'), drv = runs.find(r => r.purpose === 'drivers');
    const top = eps && eps.result && eps.result.rows.slice().sort((a, b) => (b.peakRatio ?? 0) - (a.peakRatio ?? 0))[0];
    // the group with the sharpest episode; with none, the first group that has values (one series per chart, never a mix)
    const withData = drv && drv.result ? drv.result.rows.find(d => d.n > 0) : null;
    const g = !plan.groupBy ? null : top ? top[plan.groupBy] : withData ? withData[plan.groupBy] : null;
    const dRows = drv && drv.result ? drv.result.rows.filter(d => !plan.groupBy || d[plan.groupBy] === g) : [];
    const lead = dRows.find(d => d.verdict === 'moves with it') || dRows.find(d => d.verdict !== 'not enough data') || null;
    const sel = ['t', ...(plan.groupBy ? [plan.groupBy] : []), m.field, ...(lead ? [lead.driver] : [])];
    const w2 = plan.groupBy && g !== null && g !== undefined ? whereOf([...scope.filter(s => s.field !== plan.groupBy), { field: plan.groupBy, values: [g] }]) : where;
    const st = format(tree(m.dataset, [...tStages, ...(w2 ? [{ where: w2 }] : []), { select: sel }, { sort: [{ field: 't' }] }]));
    const t = parse(st), sr = { purpose: 'series', tree: t, query: st };
    try { sr.result = Engine.run(store, t, runOpts); } catch (e) { if (!(e instanceof QueryError)) throw e; sr.error = e.reason || e.message; }
    runs.push(sr);
    out.chart = { kind: 'degradation', series: runs.indexOf(sr), episodes: runs.indexOf(eps), group: g, groupField: plan.groupBy, metric: m.field, driver: lead ? lead.driver : null,
      metricLabel: m.label, driverLabel: lead ? (plan.driverLabels[lead.driver] || lead.driver) : null, unit: m.unit };
  }

  if (unknown.length) interpretation.push(`I didn't understand: ${unknown.map(w => `'${w}'`).join(', ')} (left out).`);
  out.intent = intent;
  out.runs = runs.map(r => Object.assign({ purpose: r.purpose, query: r.query, tree: r.tree }, r.result ? { result: r.result } : {}, r.error ? { error: r.error } : {}));
  out.query = runs[0].query;
  out.tree = runs[0].tree;
  out.answer = Answer.compose(plan, runs);
  return out;
}
