// Model-written queries: an optional fallback for questions the plain-English Ask (ask.mjs) does not understand.
//
// Off unless the operator turns it on, against any OpenAI-compatible endpoint (OpenAI, a LiteLLM gateway, a vLLM on
// the box): `fleetops query ask --llm-endpoint URL --llm-model NAME [--llm-key-env VAR] [--llm fallback|always]`, and
// the same on `fleetops serve` and `fleetops query ui` (or FLEETOPS_LLM_ENDPOINT, FLEETOPS_LLM_MODEL,
// FLEETOPS_LLM_KEY_ENV, FLEETOPS_LLM_MODE).
//
// The boundary:
//   - the model gets the question and the catalog of what the caller's store holds (dataset and field names, types,
//     units, record counts and time ranges), the query language and a few saved queries as examples. Never a record,
//     never a value from one, never another tenant's coverage (the caller's view is already scoped);
//   - it answers with a query, which is parsed and checked like any other (parse.mjs) and run on the same engine with
//     the same budgets. An invalid query gets one retry with the error, then the question is not answered. Nothing the
//     model writes runs without passing the checks; there is no code in a query to run;
//   - the answer's sentences are written here from the results, not by the model, and the response says the query
//     was model-written so a person checks it;
//   - the key is read from the named environment variable at call time; it is never stored, logged, echoed in an
//     error, written to output or sent to a browser. Endpoints are https, or http on this machine only, and must be on
//     the egress allowlist when one is set (FLEETOPS_EGRESS_ALLOW, --on-prem).
import * as Catalog from './catalog.mjs';
import * as Engine from './engine.mjs';
import * as Saved from './saved.mjs';
import * as Answer from './answer.mjs';
import { QueryError, checkTree, format, parse } from './parse.mjs';
import { ask } from './ask.mjs';
import { egressAllowed } from '../security.mjs';

export const MODES = ['fallback', 'always'];
export const LIMITS = { timeoutMs: 30_000, maxResponseBytes: 256 << 10, maxQuestion: 500 };
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const given = v => v !== undefined && v !== null && v !== true && String(v).trim() !== '';

export class LlmError extends Error {}

// The model settings from CLI options (o) and, where allowed, the environment. null when not turned on.
// useEnv: serve and query ui read FLEETOPS_LLM_*; `query ask` takes flags only, so an agent running the CLI (MCP
// fleet_ask) never reaches a model through the environment.
export function llmConfig(o = {}, { env = process.env, useEnv = false } = {}) {
  const from = (flag, name) => (given(o[flag]) ? String(o[flag]).trim() : useEnv && given(env[name]) ? String(env[name]).trim() : null);
  const endpoint = from('llm-endpoint', 'FLEETOPS_LLM_ENDPOINT'), model = from('llm-model', 'FLEETOPS_LLM_MODEL');
  const keyEnv = from('llm-key-env', 'FLEETOPS_LLM_KEY_ENV'), mode = from('llm', 'FLEETOPS_LLM_MODE');
  if (o.llm === true) throw new LlmError(`--llm takes ${MODES.join(' or ')}`);
  for (const k of ['llm-endpoint', 'llm-model', 'llm-key-env']) if (o[k] === true) throw new LlmError(`--${k} needs a value`);
  if (!endpoint && !model && !keyEnv && !mode) return null;
  if (!endpoint) throw new LlmError('the model fallback needs --llm-endpoint URL (an OpenAI-compatible API, e.g. https://api.openai.com/v1)');
  if (!model) throw new LlmError('the model fallback needs --llm-model NAME');
  if (mode && !MODES.includes(mode)) throw new LlmError(`--llm takes ${MODES.join(' or ')} (got ${mode})`);
  if (keyEnv && !ENV_NAME.test(keyEnv)) throw new LlmError('--llm-key-env takes the NAME of an environment variable that holds the key, not the key');
  let u;
  try { u = new URL(endpoint); } catch { throw new LlmError('--llm-endpoint is not a URL'); }
  if (u.username || u.password) throw new LlmError('--llm-endpoint must not carry credentials; put the key in an environment variable and name it with --llm-key-env');
  if (u.search || u.hash) throw new LlmError('--llm-endpoint takes a base URL without a query or fragment');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname))) throw new LlmError('--llm-endpoint must be https, or http on this machine only (localhost, 127.0.0.1, ::1)');
  // the egress allowlist (FLEETOPS_EGRESS_ALLOW, or --on-prem) covers the model too: the catalog it would get leaves here
  if (!egressAllowed(u.href, env.FLEETOPS_EGRESS_ALLOW)) throw new LlmError(`--llm-endpoint ${u.hostname} is not on the egress allowlist (FLEETOPS_EGRESS_ALLOW or --on-prem); add it there, or use a model inside it`);
  const base = u.href.replace(/\/+$/, '');
  const chatUrl = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
  return Object.freeze({ chatUrl, origin: u.origin, model, keyEnv: keyEnv || null, mode: mode || 'fallback', timeoutMs: LIMITS.timeoutMs, maxResponseBytes: LIMITS.maxResponseBytes });
}

// What a page may learn: whether the server can write queries with a model, and when. No endpoint, model or key.
export const capability = cfg => (cfg ? { enabled: true, mode: cfg.mode } : { enabled: false });

// ---- what the model sees -----------------------------------------------------------------------------------------
const iso = t => (Number.isFinite(t) ? new Date(t * 1000).toISOString() : null);
// The catalog of the caller's (scoped) store: names, types, units and counts. Only catalogued fields: an uncatalogued
// path can be a value (a tenant name used as a key), so it stays home.
export function modelCatalog(view) {
  const cov = Catalog.coverage(view);
  const datasets = Object.entries(cov.datasets).map(([name, c]) => {
    const d = Catalog.dataset(name);
    const fields = Object.entries(d.fields).map(([f, m]) => Object.assign({ name: f, type: m.type }, m.unit ? { unit: m.unit } : {},
      m.percentile ? { percentile: true } : {}, m.counter ? { counter: true } : {}, m.key ? { key: true } : {}, { desc: m.desc, fill: c.fields[f] ? c.fields[f].fill : 0 }));
    return { name, grain: d.grain, records: c.records, from: iso(c.from), to: iso(c.to), fields };
  });
  const relations = Object.entries(Catalog.RELATIONS).map(([name, r]) => ({ name, from: r.from, to: r.to, desc: r.desc }));
  return { datasets, absent: cov.absent, relations };
}

const LANGUAGE = `FleetQL: one dataset and a pipeline of stages.
FROM dataset [AS a]
| SINCE 1h                                  window (clock - 1h, clock]; the clock is the dataset's latest record
| BETWEEN "2026-12-01T00:00:00Z" AND "..."  window [from, to)
| WHERE expr | EXTEND name = expr
| FOLLOW holder|gpus|node|pool AS b         what each row names, at the row's own time
| SUMMARIZE name = agg(expr) [, ...] [BY [name =] expr [, ...]]
| SELECT path [, ...] | SORT path [ASC|DESC] | LIMIT n
Values: "text", numbers, durations (30s, 5m, 6h, 7d), true, false, null. Operators: = != < <= > >= AND OR NOT, IN (...), IS [NOT] NULL, + - * /.
Functions: safe_ratio(n, d), bin(t, 1h), contains(text, "part"). Aggregates: count(), count(x), count_distinct(x), sum, avg, min, max, p50, p95, p99.
Rules: a percentile field (ttftP99) is already a percentile per window: never avg() or p99() it, use max/min or SORT. A counter field is cumulative: never sum() it. Use only datasets and fields from the catalog. Always give a window (SINCE or BETWEEN; SINCE 24h when the question names none). End with LIMIT 100 or less unless the result is already summarized.`;

function examples() {
  return Saved.listSaved().filter(s => !Object.values(s.params).some(p => p.required)).slice(0, 6)
    .map(s => ({ question: s.description, query: format(Saved.savedTree(s.name, Object.create(null))) }));
}

export function messagesFor(view, question) {
  const system = `You turn a question about a GPU and LLM-inference fleet into ONE read-only FleetQL query over the datasets in the catalog.
Reply with a JSON object only: {"query": "<FleetQL text>"}, or {"cannot": "<why>"} when no dataset in the catalog can answer it.
${LANGUAGE}
Examples (description, then its query):
${examples().map(e => `- ${e.question}\n  ${e.query.replace(/\n/g, ' ')}`).join('\n')}`;
  return [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify({ question, catalog: modelCatalog(view) }) }];
}

// ---- the model's reply -------------------------------------------------------------------------------------------
// The JSON object in a reply: bare, or in a ```json fence, or the first {...} in the text.
export function replyObject(text) {
  const s = String(text || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const body = fenced ? fenced[1].trim() : s;
  const a = body.indexOf('{'), b = body.lastIndexOf('}');
  if (a < 0 || b < a) throw new QueryError('the reply is not a JSON object with a query');
  let o;
  try { o = JSON.parse(body.slice(a, b + 1)); } catch (e) { throw new QueryError(`the reply is not valid JSON (${e.message})`); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new QueryError('the reply is not a JSON object with a query');
  return o;
}
// → a checked query tree, or { cannot } when the model says the catalog cannot answer
export function treeOf(o) {
  if (typeof o.cannot === 'string' && o.query === undefined && o.tree === undefined) return { cannot: o.cannot.slice(0, 300) };
  if (typeof o.query === 'string') return { tree: parse(o.query) };
  if (o.tree && typeof o.tree === 'object' && !Array.isArray(o.tree)) return { tree: checkTree(o.tree) };
  if (o.query && typeof o.query === 'object' && !Array.isArray(o.query)) return { tree: checkTree(o.query) };
  if (typeof o.from === 'string') return { tree: checkTree(o) };
  throw new QueryError('the reply has no "query"');
}

// ---- the call ----------------------------------------------------------------------------------------------------
async function readCapped(res, max) {
  if (!res.body) return '';
  const parts = []; let n = 0;
  for await (const c of res.body) {
    n += c.length;
    if (n > max) { try { await res.body.cancel(); } catch { /* already closed */ } throw new LlmError(`the model's reply is larger than ${max} bytes`); }
    parts.push(Buffer.from(c));
  }
  return Buffer.concat(parts).toString('utf8');
}

// One chat completion → the reply text. Errors say what went wrong without the key or the reply body.
export async function chat(cfg, messages, { jsonMode = true, fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const key = cfg.keyEnv ? env[cfg.keyEnv] : null;
  if (cfg.keyEnv && !key) throw new LlmError(`the environment variable ${cfg.keyEnv} (the model key) is not set`);
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;
    const body = Object.assign({ model: cfg.model, messages }, jsonMode ? { response_format: { type: 'json_object' } } : {});
    const res = await fetchImpl(cfg.chatUrl, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal: ctrl.signal });
    if (res.status >= 300 && res.status < 400) throw new LlmError(`the model endpoint redirected (HTTP ${res.status}); give its final URL`);
    const text = await readCapped(res, cfg.maxResponseBytes);
    if (!res.ok) throw Object.assign(new LlmError(`the model endpoint answered HTTP ${res.status}`), { status: res.status, jsonMode: res.status === 400 && /response_format|json_object|json mode/i.test(text) });
    let j;
    try { j = JSON.parse(text); } catch { throw new LlmError('the model endpoint did not answer with JSON'); }
    const content = j && j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : undefined;
    if (typeof content !== 'string') throw new LlmError('the model endpoint answered without a message');
    return content;
  } catch (e) {
    if (e instanceof LlmError) throw e;
    if (e && e.name === 'AbortError') throw new LlmError(`the model did not answer within ${Math.round(cfg.timeoutMs / 1000)} s`);
    const code = e && e.cause && e.cause.code ? e.cause.code : e && e.code ? e.code : 'network error';
    throw new LlmError(`could not reach the model endpoint (${code})`);
  } finally { clearTimeout(timer); }
}

// ---- ask, with the model where the patterns stop -----------------------------------------------------------------
const runOptsOf = o => ({ at: o.at, maxRows: o.maxRows, maxScan: o.maxScan, deadlineMs: o.deadlineMs, scope: o.scope });

// view: the caller's store (scoped); cfg: llmConfig(); → what ask() returns, plus generatedBy and model
export async function askWithModel(view, question, opts = {}, cfg, deps = {}) {
  if (!cfg) return ask(view, question, opts);
  let rules = null;
  if (cfg.mode === 'fallback') {
    rules = ask(view, question, opts);
    // the patterns understood it (or it is about data this store lacks): the model adds nothing
    if (!(rules.unsupported && rules.intent === 'none')) return Object.assign(rules, { generatedBy: 'rules' });
  } else {
    if (typeof question !== 'string' || !question.trim()) throw new QueryError('ask needs a question, e.g. "What is the TTFT in EU?"');
    if (question.length > LIMITS.maxQuestion) throw new QueryError(`a question is at most ${LIMITS.maxQuestion} characters`);
  }
  const giveUp = reason => {
    if (rules) { rules.notes.push(`The model fallback could not answer: ${reason}`); return Object.assign(rules, { generatedBy: 'rules', model: { name: cfg.model, error: reason } }); }
    return { question, intent: 'model', interpretation: [], unknown: [], notes: [`The model could not answer: ${reason}`], runs: [], query: null, tree: null, unsupported: true,
      answer: ['I could not answer this question. Try one of the example questions, a saved query, or write the query in the editor.'], generatedBy: 'llm', model: { name: cfg.model, error: reason } };
  };
  const messages = messagesFor(view, question);
  let jsonMode = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    let reply;
    try { reply = await chat(cfg, messages, Object.assign({ jsonMode }, deps)); } catch (e) {
      if (!(e instanceof LlmError)) throw e;
      // a server without JSON mode: the same request again without it (not the retry for an invalid query)
      if (e.jsonMode && jsonMode) { jsonMode = false; attempt--; continue; }
      return giveUp(e.message);
    }
    let tree, result;
    try {
      const t = treeOf(replyObject(reply));
      if (t.cannot !== undefined) return giveUp(`the model says the data here cannot answer it (${t.cannot})`);
      tree = t.tree;
      result = Engine.run(view, tree, runOptsOf(opts));
    } catch (e) {
      if (!(e instanceof QueryError)) throw e;
      const why = e.reason || e.message;
      if (attempt === 1) return giveUp(`its query was not valid twice (${why})`);
      messages.push({ role: 'assistant', content: String(reply).slice(0, 4000) }, { role: 'user', content: `That query is not valid: ${why}. Reply with a corrected JSON object {"query": "..."}.` });
      continue;
    }
    const query = format(tree);
    return {
      question, intent: 'model', unknown: [], notes: rules ? ['The built-in patterns did not understand this question, so a model wrote the query.'] : [],
      interpretation: [`A model (${cfg.model}) wrote this query from the catalog of what this store holds; no records were sent to it.`,
        'The query ran on the same engine and budgets as any other; check it before relying on the answer.'],
      runs: [{ purpose: 'model', query, tree, result }], query, tree, answer: Answer.resultSentences(result), generatedBy: 'llm', model: { name: cfg.model },
    };
  }
  return giveUp('no valid query');
}
