// fleetops CLI: query (see ../fleetops.mjs for the entry point and dispatch)
import * as Catalog from '../../src/query/catalog.mjs';
import * as Parse from '../../src/query/parse.mjs';
import * as Engine from '../../src/query/engine.mjs';
import { J, OUT, say, fmt, read, time } from './common.mjs';

// fleetops query schema [--dataset X]: the datasets, their fields and units, and what this store holds of each
function schemaCmd(store, o) {
  const only = o.dataset && o.dataset !== true ? String(o.dataset) : undefined;
  const cat = Catalog.catalog();
  if (only && !Catalog.isDataset(only)) throw new Error(`no dataset "${only}": one of ${cat.datasets.map(d => d.name).join(', ')}`);
  const cov = Catalog.coverage(store, { dataset: only });
  const datasets = cat.datasets.filter(d => !only || d.name === only).map(d => Object.assign({}, d, { coverage: cov.datasets[d.name] || null }));
  if (J) { OUT.schema = { store: store.dir, datasets, relations: cat.relations, absent: cov.absent }; return; }
  for (const d of datasets) {
    const c = d.coverage;
    if (!only && !c) continue;
    say(`${d.name}: ${d.grain}`);
    say(c ? `  ${c.records} record(s) over ${c.days} day(s), ${fmt(c.from)} → ${fmt(c.to)}; sources ${Object.keys(c.sources).join(', ')}` : '  nothing in this store');
    const fields = new Set([...Object.keys(d.fields), ...Object.keys((c && c.fields) || {})]);
    for (const f of [...fields].sort()) {
      const m = d.fields[f], fill = c && c.fields[f] ? `${Math.round(c.fields[f].fill * 100)}%` : c ? '–' : '';
      const flags = m ? [m.key && 'key', m.percentile && 'percentile', m.counter && 'counter'].filter(Boolean).join(',') : 'uncatalogued';
      if (only || (c && c.fields[f])) say(`  ${f.padEnd(18)} ${(m ? m.type : '').padEnd(7)} ${(m && m.unit ? m.unit : '').padEnd(7)} ${fill.padStart(5)}  ${flags ? `[${flags}] ` : ''}${m ? m.desc : ''}`);
    }
  }
  if (!only) say(`\nNot in this store (not answerable here): ${cov.absent.join(', ') || 'none'}`);
  say(`\nFOLLOW relations: ${Object.entries(cat.relations).map(([k, r]) => `${k} (${r.desc})`).join('; ')}`);
}

const USAGE = `fleetops query schema [--dataset X] --store DIR
fleetops query run --store DIR (--query TEXT | --file F | --json-query F) [--at T] [--max-rows N] [--explain] [--json]`;

// the query tree, from text (--query, --file) or from JSON (--json-query): one of them
export function treeFrom(o) {
  const given = ['query', 'file', 'json-query'].filter(k => o[k] !== undefined && o[k] !== true);
  if (given.length !== 1) throw new Error(`give exactly one of --query TEXT, --file F or --json-query F\n\n${USAGE}`);
  if (given[0] === 'query') return Parse.parse(String(o.query));
  if (given[0] === 'file') return Parse.parse(read(o.file));
  let x;
  try { x = JSON.parse(read(o['json-query'])); } catch (e) { throw new Error(`${o['json-query']}: not JSON (${e.message})`); }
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
    const cols = r.columns.map(c => c.name).slice(0, 12);
    const w = cols.map(c => Math.min(40, Math.max(c.length, ...r.rows.slice(0, 200).map(x => cell(x[c]).length))));
    say('');
    say(cols.map((c, i) => c.padEnd(w[i])).join('  '));
    for (const x of r.rows.slice(0, 200)) say(cols.map((c, i) => cell(x[c]).slice(0, 40).padEnd(w[i])).join('  '));
    if (r.rows.length > 200) say(`… ${r.rows.length - 200} more (use --json)`);
  }
  for (const w of r.warnings) say(`note: ${w}`);
}

function runCmd(store, o) {
  const tree = treeFrom(o), opts = runOpts(o);
  if (o.explain) {
    const x = Engine.explain(tree, opts);
    if (J) { OUT.explain = x; return; }
    say(x.text); say(JSON.stringify({ window: x.window, clock: x.clock, stages: x.stages, fanout: x.fanout, budgets: x.budgets, warnings: x.warnings }, null, 1));
    return;
  }
  const r = Engine.run(store, tree, opts);
  if (J) { OUT.query = r; return; }
  printResult(r);
}

export async function queryCmd(store, cmd, rest, o) {
  if (cmd === 'schema') return schemaCmd(store, o);
  if (cmd === 'run') return runCmd(store, o);
  throw new Error(USAGE);
}
