// fleetops CLI: query (see ../fleetops.mjs for the entry point and dispatch)
import * as Catalog from '../../src/query/catalog.mjs';
import * as Parse from '../../src/query/parse.mjs';
import * as Engine from '../../src/query/engine.mjs';
import * as Saved from '../../src/query/saved.mjs';
import { ask } from '../../src/query/ask.mjs';
import { llmConfig, askWithModel } from '../../src/query/llm.mjs';
import { makeSnapshot, SNAPSHOT_MAX_BYTES } from '../../src/query/snapshot.mjs';
import { loadExample } from '../../src/query/example.mjs';
import { uiServer } from '../../src/query/api.mjs';
import { resultHtml, NAME } from '../../src/query/page.mjs';
import { originsFrom } from '../../src/query/cors.mjs';
import * as Sec from '../../src/security.mjs';
import { fieldNames as genaiNames } from '../../src/genai-metrics.mjs';
import fs from 'node:fs';
import { J, OUT, say, fmt, read, time } from './common.mjs';

// fleetops query schema [--dataset X]: the datasets, their fields and units, and what this store holds of each
function schemaCmd(store, o) {
  const only = o.dataset && o.dataset !== true ? String(o.dataset) : undefined;
  const schema = Catalog.schemaOf(store, { dataset: only }), { datasets } = schema;
  // serving and gateway fields carry the OpenTelemetry GenAI metric names that fill them (src/genai-metrics.mjs)
  const gn = genaiNames();
  for (const d of datasets) if (d.name === 'serving' || d.name === 'gateway') d.fields = Object.fromEntries(Object.entries(d.fields).map(([f, m]) => [f, gn[f] ? Object.assign({}, m, { genai: gn[f] }) : m]));
  if (J) { OUT.schema = schema; return; }
  for (const d of datasets) {
    const c = d.coverage;
    if (!only && !c) continue;
    say(`${d.name}: ${d.grain}`);
    say(c ? `  ${c.records} record(s) over ${c.days} day(s), ${fmt(c.from)} → ${fmt(c.to)}; sources ${Object.keys(c.sources).join(', ')}` : '  nothing in this store');
    const fields = new Set([...Object.keys(d.fields), ...Object.keys((c && c.fields) || {})]);
    for (const f of [...fields].sort()) {
      const m = d.fields[f], fill = c && c.fields[f] ? `${Math.round(c.fields[f].fill * 100)}%` : c ? '–' : '';
      const flags = m ? [m.key && 'key', m.percentile && 'percentile', m.counter && 'counter'].filter(Boolean).join(',') : 'uncatalogued';
      if (only || (c && c.fields[f])) say(`  ${f.padEnd(18)} ${(m ? m.type : '').padEnd(7)} ${(m && m.unit ? m.unit : '').padEnd(7)} ${fill.padStart(5)}  ${flags ? `[${flags}] ` : ''}${m ? m.desc : ''}${m && m.genai ? `  (OTel GenAI: ${m.genai.filter(n => !/legacy/.test(n)).join(', ')})` : ''}`);
    }
  }
  if (!only) say(`\nNot in this store (not answerable here): ${schema.absent.join(', ') || 'none'}`);
  say(`\nFOLLOW relations: ${Object.entries(schema.relations).map(([k, r]) => `${k} (${r.desc})`).join('; ')}`);
}

const USAGE = `fleetops query schema [--dataset X] --store DIR
fleetops query run --store DIR (--query TEXT | --file F | --json-query F | --tree JSON | NAME [--param k=v]...) [--at T] [--max-rows N] [--explain] [--html FILE] [--json]
fleetops query ask "QUESTION" --store DIR [--at T] [--max-rows N] [--llm-endpoint URL --llm-model NAME [--llm-key-env VAR] [--llm fallback|always]] [--json]
fleetops query snapshot --store DIR --from T --to T --out FILE
fleetops query saved
fleetops query demo
fleetops query ui --store DIR [--port 9401] [--host 127.0.0.1] [--tokens FILE] [--cors-origin ORIGIN]... [--demo] [--llm-endpoint URL --llm-model NAME ...]`;

// the query tree, from text (--query, --file), JSON (--json-query) or a saved query's name (with --param): one of them
export function treeFrom(o, name) {
  const given = ['query', 'file', 'json-query', 'tree'].filter(k => o[k] !== undefined && o[k] !== true);
  if (name) {
    if (given.length) throw new Error(`a saved query (${name}) or --${given[0]}, not both`);
    return Saved.savedTree(name, Saved.paramsFrom(o.param));
  }
  if (o.param) throw new Error('--param goes with a saved query: fleetops query run NAME --param k=v (fleetops query saved lists them)');
  if (given.length !== 1) throw new Error(`give exactly one of --query TEXT, --file F, --json-query F, --tree JSON or a saved query NAME\n\n${USAGE}`);
  if (given[0] === 'query') return Parse.parse(String(o.query));
  if (given[0] === 'file') return Parse.parse(read(o.file));
  const src = given[0] === 'tree' ? String(o.tree) : read(o['json-query']), what = given[0] === 'tree' ? '--tree' : o['json-query'];
  let x;
  try { x = JSON.parse(src); } catch (e) { throw new Error(`${what}: not JSON (${e.message})`); }
  return Parse.checkTree(x);
}
const atOf = o => {
  if (o.at === undefined) return undefined;
  const t = o.at === true ? null : time(String(o.at));
  if (t == null || !Number.isFinite(t)) throw new Error(`--at takes a time: "2026-12-01T00:00:00Z" or epoch seconds (got ${o.at})`);
  return t;
};
export const runOpts = o => ({ at: atOf(o), maxRows: o['max-rows'] !== undefined ? +o['max-rows'] : undefined,
  maxScan: o['max-scan'] !== undefined ? +o['max-scan'] : undefined, deadlineMs: o['deadline-ms'] !== undefined ? +o['deadline-ms'] : undefined });

const cell = v => (v === null || v === undefined ? '–' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : String(+v.toFixed(4))) : typeof v === 'object' ? JSON.stringify(v) : String(v));
export function printResult(r) {
  say(`${r.text.replace(/\n/g, ' ')}`);
  say(`clock ${r.clock ? `${fmt(r.clock.at)} (${r.clock.from})` : '–'}; ${r.grain}; scanned ${r.stats.scanned}, ${r.rows.length} row(s), ${r.stats.elapsedMs} ms${r.status === 'truncated' ? ', TRUNCATED' : ''}`);
  if (r.rows.length) {
    const cols = r.columns.map(c => c.name).slice(0, 12), isTime = new Set(r.columns.filter(c => c.time).map(c => c.name));
    const show = (x, c) => (isTime.has(c) && typeof x[c] === 'number' ? fmt(x[c]) : cell(x[c]));
    const w = cols.map(c => Math.min(40, Math.max(c.length, ...r.rows.slice(0, 200).map(x => show(x, c).length))));
    say('');
    say(cols.map((c, i) => c.padEnd(w[i])).join('  '));
    for (const x of r.rows.slice(0, 200)) say(cols.map((c, i) => show(x, c).slice(0, 40).padEnd(w[i])).join('  '));
    if (r.rows.length > 200) say(`… ${r.rows.length - 200} more (use --json)`);
  }
  for (const w of r.warnings) say(`note: ${w}`);
}

function runCmd(store, rest, o) {
  if (rest.length > 1) throw new Error(`one saved query at a time (got ${rest.join(' ')})`);
  const tree = treeFrom(o, rest[0]), opts = runOpts(o);
  if (o.explain) {
    const x = Engine.explain(tree, opts);
    if (J) { OUT.explain = x; return; }
    say(x.text); say(JSON.stringify({ window: x.window, clock: x.clock, stages: x.stages, fanout: x.fanout, budgets: x.budgets, warnings: x.warnings }, null, 1));
    return;
  }
  const r = Engine.run(store, tree, opts);
  if (o.html && o.html !== true) { fs.writeFileSync(o.html, resultHtml(r)); if (!J) say(`wrote ${o.html}: ${r.rows.length} row(s)`); }
  if (J) { OUT.query = r; return; }
  if (!o.html) printResult(r);
}

// fleetops query ui: the query page and its API on this machine, read-only (no ingest, no agent, no other routes)
async function uiCmd(store, o) {
  if (o.demo) { const loaded = loadExample(store); say(`store ${store.dir}: ${Object.entries(loaded).map(([k, n]) => `${k} ${n}`).join(', ')} (the demo fleet)`); }
  const port = o.port !== undefined && o.port !== true ? +o.port : 9401, host = o.host && o.host !== true ? String(o.host) : '127.0.0.1';
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--port takes a port number (got ${o.port})`);
  const tokens = o.tokens && o.tokens !== true ? Sec.loadTokens(o.tokens) : null;
  const corsOrigins = originsFrom(o['cors-origin']);
  const llm = llmConfig(o, { useEnv: true });
  const srv = uiServer(store, { tokens, audit: Sec.auditor(store.dir), host, noAuth: !!o['no-auth'], corsOrigins, llm });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, host, resolve); });
  const shown = host.includes(':') ? `[${host}]` : host;
  console.log(`${NAME} on http://${shown}:${srv.address().port}/query  store ${store.dir}  ${tokens ? `${tokens.length} token(s)` : 'open (no tokens)'}${corsOrigins.length ? `  query routes open to ${corsOrigins.join(', ')}` : ''}${llm ? `  Ask: model fallback on (${llm.mode})` : ''}  (Ctrl+C stops it)`);
  const stop = () => { srv.close(); if (store.close) store.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  await new Promise(() => {});
}

// fleetops query ask "QUESTION": the question as queries on the same engine, their results and a few sentences
// --llm-endpoint …: where the patterns stop, a model writes the query (src/query/llm.mjs); flags only, never the
// environment, so an agent running this command never reaches a model it was not given
async function askCmd(store, rest, o) {
  const q = o.question && o.question !== true ? String(o.question) : rest.join(' ');
  if (!q.trim()) throw new Error(`a question, in quotes: fleetops query ask "What is the TTFT in EU?"\n\n${USAGE}`);
  const llm = llmConfig(o);
  const a = llm ? await askWithModel(store, q, runOpts(o), llm) : ask(store, q, runOpts(o));
  if (J) { OUT.ask = a; return; }
  if (a.generatedBy === 'llm' && a.query) say(`(model-written query, by ${a.model.name}: check it before relying on the answer)`);
  for (const line of a.answer) say(line);
  say('\nWhat I understood:');
  for (const line of a.interpretation) say(`  - ${line}`);
  for (const n of a.notes) say(`  note: ${n}`);
  if (a.suggestions) {
    say('\nSaved queries that may help:');
    for (const s of a.suggestions.saved) say(`  fleetops query run ${s.name}    ${s.description}`);
    say('Questions it understands, for example:');
    for (const x of a.suggestions.questions) say(`  "${x}"`);
  }
  for (const r of a.runs) {
    say(`\n== ${r.purpose} (the query; fleetops query run --query '…' runs it again)`);
    if (r.error) { say(`${r.query.replace(/\n/g, ' ')}\nerror: ${r.error}`); continue; }
    if (r.purpose === 'series') { say(`${r.query.replace(/\n/g, ' ')}\n${r.result.rows.length} row(s): the series behind the chart (--json for the rows)`); continue; }
    printResult(r.result);
  }
}

// fleetops query saved: the named queries and their parameters
function savedCmd() {
  const list = Saved.listSaved();
  if (J) { OUT.saved = list; return; }
  for (const s of list) {
    say(`${s.name}: ${s.description}`);
    say(`  params: ${Object.entries(s.params).map(([k, p]) => `${k} (${p.type}${p.required ? ', required' : `, default ${p.default}`})`).join(', ') || 'none'}`);
    say(`  ${s.text}\n`);
  }
}

// fleetops query demo: the synthetic two-site fleet in a store, and three saved queries on it
const DEMO = [['xid_timeline', {}], ['gpu_blast_radius', { node: 'sd-gpu-01', gpu: '0' }], ['pools_over_ttft', { target_s: '1' }]];
function demoCmd(store) {
  const loaded = loadExample(store);
  const runs = DEMO.map(([name, params]) => ({ name, params, result: Engine.run(store, Saved.savedTree(name, params)) }));
  if (J) { OUT.demo = { store: store.dir, loaded, runs }; return; }
  say(`store ${store.dir}: ${Object.entries(loaded).map(([k, n]) => `${k} ${n}`).join(', ')} (examples/query/fleet.json; nothing new when it was loaded before)`);
  for (const r of runs) {
    say(`\n== fleetops query run ${r.name}${Object.entries(r.params).map(([k, v]) => ` --param ${k}=${v}`).join('')} --store ${store.dir}`);
    printResult(r.result);
  }
}

export async function queryCmd(store, cmd, rest, o) {
  if (cmd === 'snapshot') {
    if (typeof o.out !== 'string') throw new Error('Provide --out FILE.');
    const snapshot = makeSnapshot(store, time(o.from), time(o.to));
    const data = JSON.stringify(snapshot);
    if (Buffer.byteLength(data) > SNAPSHOT_MAX_BYTES) throw new Error('Snapshot exceeds 10 MiB; export a smaller time range.');
    fs.writeFileSync(o.out, data, { flag: 'wx', mode: 0o600 });
    const count = Object.values(snapshot.records).reduce((n, rows) => n + rows.length, 0);
    if (J) OUT.snapshot = { file: o.out, count }; else say('Wrote ' + count + ' records to ' + o.out + ' (review sensitive fields before sharing).');
    return;
  }
  if (cmd === 'schema') return schemaCmd(store, o);
  if (cmd === 'run') return runCmd(store, rest, o);
  if (cmd === 'saved') return savedCmd();
  if (cmd === 'ask') return askCmd(store, rest, o);
  if (cmd === 'demo') return demoCmd(store);
  if (cmd === 'ui') return uiCmd(store, o);
  throw new Error(USAGE);
}
