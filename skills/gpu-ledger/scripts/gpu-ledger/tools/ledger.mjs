#!/usr/bin/env node
// gpu-ledger: GPU billing and waste, for any cluster. See README.md.
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as A from '../src/adapters.mjs';
import * as Cloud from '../src/cloud.mjs';
import { ledger, groupBy, budgets as budgetsOf, loaded, isoMs } from '../src/ledger.mjs';
import { insights, sizerFrom } from '../src/insights.mjs';
import { reportText, showbackCsv, focusCsv, toCsv } from '../src/export.mjs';
import { html } from '../src/html.mjs';
import { rateCard } from '../src/core.mjs';
import { demo } from '../src/demo.mjs';
import * as FR from '../src/focus-reconcile.mjs';
import * as FT from '../src/focus-tokens.mjs';
import * as FI from '../src/focus-import.mjs';

const HELP = `gpu-ledger: who used which GPUs, what it cost, how much of it was useful, and where to save.

Bring usage in (appends to --out, JSON lines):
  gpu-ledger import k8s --pods pods.json [--nodes nodes.json] [--prom dcgm_sm.json,dcgm_fb_used.json,dcgm_fb_free.json,vllm_tokens.json] [--cluster C] --out usage.jsonl
  gpu-ledger import slurm sacct.txt [--cluster C] [--gpu-type H100] --out usage.jsonl
        (sacct -a -P -X --format=JobID,JobName,User,Account,Partition,State,Start,End,NodeList,AllocTRES)
  gpu-ledger import opencost allocation.json [--cluster C] --out usage.jsonl     (/allocation?aggregate=pod&step=1h)
  gpu-ledger import csv FILE [--map start=Start,end=End,gpus=GPUs,user=Owner,...] --out usage.jsonl
  gpu-ledger import aws-cur cur.csv[.gz] [--cluster C] --out usage.jsonl          (AWS CUR 2.0 or legacy CUR, with resource IDs)
  gpu-ledger import gcp-billing export.json[l] [--cluster C] --out usage.jsonl    (Cloud Billing export to BigQuery, as JSON)
  gpu-ledger import focus --bill FILE[,FILE] [--cost billed|effective] [--gpu-type H100 | INSTANCE=TYPE,…] [--cluster C] --out usage.jsonl
        (any provider's FOCUS cost-and-usage export: Azure, OCI, neoclouds; Virtual Machines and FOCUS 1.5 Bare Metal)
  gpu-ledger import acme acme_trace_kalos.csv --out usage.jsonl                    (public trace)
  gpu-ledger import maas instance_daily.csv [--origin 2026-01-01] --out usage.jsonl  (public trace: Alibaba MaaS 2026, as CSV)
  gpu-ledger import philly --jobs cluster_job_log --util cluster_gpu_util --machines cluster_machine_list [--from T --to T] [--capacity-out cap.json] --out usage.jsonl

Read it (every command takes --usage FILE[,FILE] and --config ledger.json, or --prices, --attribution, --capacity,
--budgets, --policy separately; --from/--to as ISO dates (UTC when no zone is given) or epoch seconds; --now T,
when records still running (no end) are counted up to, default the clock: set it to when the usage was exported;
--json):
  gpu-ledger report [--by org,team] [--top 10] [--format text|md|json|html] [--out FILE]
  gpu-ledger insights [--top 20]                    where to save, per month, with evidence, owner and basis
  gpu-ledger showback [--by org,team,user,project,useCase,gpuType] [--period month|week|day] --out showback.csv
  gpu-ledger focus --out focus.csv [--account ID]    FOCUS 1.4 cost-and-usage rows (+ x_ columns for the classes)
  gpu-ledger rates                                   the price per GPU-hour per type and provider, with its parts
  gpu-ledger demo [--out DIR]                        a demo org with planted waste (files + the commands to try)

Reconcile FOCUS files from other tools (no --usage needed):
  gpu-ledger focus-reconcile --bill aws.csv,gcp.json --gateway litellm.csv [--map bedrock=AWS] [--period day|month] [--tolerance 0.05] [--emit allocation.csv]
        the cloud bill against the AI gateway's FOCUS export (LiteLLM): what a plain union counts twice, model spend that
        never went through the gateway, gateway prices above the bill, ProviderName vs ServiceProviderName drift; --emit
        writes the bill's model rows split by caller and model, adding up to the bill
  gpu-ledger focus-tokens --bill aws.csv,gcp.json [--gateway litellm.csv] [--cost billed|effective] [--by provider|principal|service] [--top 10] [--from DAY --to DAY] [--map bedrock=AWS] [--format text|md|json]
        what each model's tokens cost per provider, from FOCUS 1.5 AI model properties (SkuPriceDetails ModelId,
        TokenDirection, TokenCacheAction): $/M input, cache read, cache write and output, cache savings, the same model
        across providers and the cheapest, top spenders, and unattributed token spend; never prints RequesterDetails

Classes: every allocated GPU-hour is useful, idle (allocated, GPU not working: needs utilization) or lost (work a
failure or preemption threw away: since the last checkpoint when known, otherwise estimated, and all of it when every
attempt failed). Capacity nobody allocated is counted per cluster and GPU type (--capacity).`;

// Every flag a command reads. A flag not here (a typo, another tool's flag) used to be dropped without a word, and so
// was every `--flag=value`, so `report --from=2026-12-01` billed the whole file; both are now read or refused.
const BOOL = new Set(['json', 'help']);
const VALUE = new Set(['usage', 'config', 'prices', 'attribution', 'capacity', 'budgets', 'policy', 'models', 'thresholds',
  'from', 'to', 'now', 'by', 'top', 'format', 'out', 'period', 'account', 'provider-name', 'sizer',
  'cluster', 'provider', 'gpu-type', 'pods', 'nodes', 'prom', 'map', 'origin', 'jobs', 'util', 'machines', 'capacity-out',
  'bill', 'gateway', 'tolerance', 'emit', 'cost']);
function args(argv) {
  const o = { _: [] }, bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const eq = a.indexOf('='), k = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (BOOL.has(k)) { if (eq >= 0) bad.push(`--${k} takes no value`); else o[k] = true; continue; }
    if (!VALUE.has(k)) { bad.push(`unknown flag ${eq < 0 ? a : a.slice(0, eq)}`); continue; }
    const v = eq >= 0 ? a.slice(eq + 1) : argv[i + 1] != null && !argv[i + 1].startsWith('--') ? argv[++i] : '';
    if (v === '') bad.push(`--${k} needs a value`); else o[k] = v;
  }
  if (bad.length) o.bad = bad;
  return o;
}
const o = args(process.argv.slice(2)), J = !!o.json, opt = k => (o[k] != null && o[k] !== true ? o[k] : undefined);
const read = f => fs.readFileSync(f, 'utf8'), json = f => JSON.parse(read(f));
const time = s => (s == null ? undefined : /^\d+(\.\d+)?$/.test(s) ? +s : Math.floor(isoMs(s) / 1000));
const say = s => { if (!J) process.stdout.write(s.endsWith('\n') ? s : s + '\n'); };
const here = path.dirname(fileURLToPath(import.meta.url));

function writeUsage(recs, extra = {}) {
  const out = opt('out'); if (!out) throw new Error('--out usage.jsonl');
  fs.appendFileSync(out, recs.map(r => JSON.stringify(r)).join('\n') + (recs.length ? '\n' : ''));
  const gh = recs.reduce((a, r) => a + r.gpus * (((r.end ?? r.start) - r.start) / 3600), 0);
  if (J) console.log(JSON.stringify({ records: recs.length, gpuHours: gh, out, ...extra })); else say(`${recs.length} usage record(s), ${Math.round(gh).toLocaleString('en-US')} GPU-h → ${out}`);
}
function loadUsage() {
  const files = (opt('usage') || '').split(',').filter(Boolean); if (!files.length) throw new Error('--usage usage.jsonl (gpu-ledger import … first, or gpu-ledger demo)');
  const recs = []; for (const f of files) for (const l of read(f).split('\n')) if (l.trim()) recs.push(JSON.parse(l));
  return recs;
}
function loadConfig() {
  const c = opt('config') ? json(opt('config')) : {};
  for (const k of ['prices', 'attribution', 'capacity', 'budgets', 'policy', 'models', 'thresholds']) if (opt(k)) c[k] = json(opt(k));
  if (c.attribution && typeof c.attribution.directory === 'string') { const f = c.attribution.directory, base = opt('config') ? path.dirname(opt('config')) : '.'; c.attribution.directory = directory(fs.existsSync(f) ? f : path.join(base, f)); }
  return c;
}
// people.csv: user,team,org → { user: { team, org } }
function directory(f) { return Object.fromEntries(A.parseCsv(read(f)).map(r => [r.user, { team: r.team, org: r.org }])); }
function sizer() {
  const p = opt('sizer') || path.join(here, '..', '..', 'inference-sizer', 'src');
  try { const req = createRequire(import.meta.url); const SC = req(path.join(p, 'catalog.js')), SM = req(path.join(p, 'model.js')), FIT = req(path.join(p, 'fit.js')); return sizerFrom(FIT, SC, SM); } catch { return null; }
}
// A time flag (--from, --to, --now, --origin): ISO date or epoch seconds, else an error naming the flag. Before, a
// value it couldn't read reached the ledger as NaN and stopped on "Invalid time value", naming no flag, and a date
// that doesn't exist (2026-02-30) rolled over into the next month and billed another window.
function timeOf(k) {
  const s = opt(k); if (s == null) return undefined;
  const t = time(s), d = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  const real = !d || new Date(Date.UTC(+d[1], +d[2] - 1, +d[3])).toISOString().slice(0, 10) === d[0];
  if (!Number.isFinite(t) || !real) throw new Error(`--${k} takes an ISO date or epoch seconds (got ${s})`);
  return t;
}
// --top: a whole number of 1 or more. Before, `--top abc` or `--top 0` cut every group row and every saving from the
// report and `insights`, exit 0, so it read as "nothing to save"; `--top 2.5` printed "… 10.5 more".
function topOr(d) {
  const s = opt('top'); if (s == null) return d;
  const n = Number(s); if (!s.trim() || !Number.isInteger(n) || n < 1) throw new Error(`--top takes a whole number of 1 or more, e.g. ${d} (got ${s})`);
  return n;
}
const FORMATS = ['text', 'md', 'json', 'html'];
// A record still running (end null) is counted up to now: the clock, or --now (when the usage was exported). Without
// it the ledger cut such a record at the latest end in the file, and dropped it when it started after that.
function asOf() {
  return opt('now') == null ? Math.floor(Date.now() / 1000) : timeOf('now');
}
function build() {
  const c = loadConfig(), L = ledger(loadUsage(), { from: timeOf('from'), to: timeOf('to'), now: asOf(), prices: c.prices, attribution: c.attribution, capacity: c.capacity, policy: c.policy });
  return { c, L };
}

async function main() {
  const [cmd, sub] = o._;
  if (!cmd || o.help || cmd === 'help') return say(HELP);
  if (o.bad) throw new Error(`${o.bad.join('; ')} (gpu-ledger --help)`);
  if (cmd === 'import') {
    const f = o._[2], text = () => read(f), common = { cluster: opt('cluster'), provider: opt('provider') };
    if (sub === 'k8s') return writeUsage(A.k8s(Object.assign({ pods: json(opt('pods')), nodes: opt('nodes') ? json(opt('nodes')) : null, prom: (opt('prom') || '').split(',').filter(Boolean).map(json) }, common)));
    if (sub === 'slurm') return writeUsage(A.slurm(text(), Object.assign({ gpuType: opt('gpu-type') }, common)));
    if (sub === 'opencost') return writeUsage(A.opencost(json(f), common));
    if (sub === 'csv') return writeUsage(A.csv(text(), Object.assign({ map: Object.fromEntries((opt('map') || '').split(',').filter(Boolean).map(x => x.split('='))) }, common)));
    if (sub === 'aws-cur') { const recs = Cloud.awsCur(f.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(f)).toString() : text(), common); if (!J) process.stderr.write(`aws-cur: ${recs.length} GPU instance line(s); skipped ${JSON.stringify(recs.skipped)}${recs.unknownTypes.length ? `; GPU-like instance types not in the registry: ${recs.unknownTypes.join(', ')}` : ''}\n`); return writeUsage(recs); }
    if (sub === 'gcp-billing') { const recs = Cloud.gcpBilling(text(), common); if (!J) process.stderr.write(`gcp-billing: ${recs.length} GPU/TPU line(s); skipped ${JSON.stringify(recs.skipped)}${recs.unknownSkus.length ? `; GPU SKUs not in the registry: ${recs.unknownSkus.join('; ')}` : ''}\n`); return writeUsage(recs); }
    if (sub === 'focus') {
      const files = [...(opt('bill') || '').split(','), ...(f ? [f] : [])].map(x => x.trim()).filter(Boolean);
      if (!files.length) throw new Error('import focus needs --bill FILE[,FILE] (FOCUS cost-and-usage exports: CSV, JSON or JSON lines)');
      if (!opt('out')) throw new Error('--out usage.jsonl');
      const recs = FI.importFocus(files.map(x => ({ name: path.basename(x), text: x.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(x)).toString() : read(x) })), { cluster: opt('cluster'), cost: opt('cost') || 'effective', gpuType: opt('gpu-type') });
      if (!J) process.stderr.write(FI.summaryText(recs.summary) + '\n');
      return writeUsage(recs, { summary: recs.summary });
    }
    if (sub === 'acme') return writeUsage(A.acme(text(), { cluster: opt('cluster') || 'kalos' }));
    if (sub === 'maas') { const recs = A.maas(text(), { origin: timeOf('origin') ?? 0 }); if (!J && (recs.skipped.noGpus || recs.skipped.noTime)) process.stderr.write(`maas: skipped ${recs.skipped.noGpus} row(s) with no GPUs or GPU-hours, ${recs.skipped.noTime} with no day\n`); return writeUsage(recs); }
    if (sub === 'philly') { const recs = await A.philly({ jobs: json(opt('jobs')), utilPath: opt('util'), machines: opt('machines') ? A.phillyMachines(read(opt('machines'))) : [], from: timeOf('from'), to: timeOf('to') }); if (opt('capacity-out')) { fs.writeFileSync(opt('capacity-out'), JSON.stringify(recs.inventory, null, 1)); say(`capacity (GPUs reporting utilization) → ${opt('capacity-out')}`); } return writeUsage(recs); }
    throw new Error('import k8s | slurm | opencost | csv | aws-cur | gcp-billing | focus | acme | maas | philly');
  }
  if (cmd === 'demo') {
    const dir = opt('out') || 'ledger-demo', d = demo(); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'usage.jsonl'), d.records.map(r => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ prices: d.prices, attribution: d.attribution, capacity: d.capacity, budgets: d.budgets }, null, 1));
    const base = `--usage ${dir}/usage.jsonl --config ${dir}/ledger.json`;
    if (J) return console.log(JSON.stringify({ dir, records: d.records.length, answers: d.answers }));
    return say(`demo org in ${dir}/: ${d.records.length} usage records over a week, two clusters, planted waste.\n\ntry:\n  gpu-ledger report ${base} --by org,team\n  gpu-ledger insights ${base}\n  gpu-ledger report ${base} --format html --out ${dir}/ledger.html\n  gpu-ledger focus ${base} --out ${dir}/focus.csv\n\nshould find: ${d.answers.kinds.join(', ')}`);
  }
  if (cmd === 'rates') {
    const card = rateCard(loadConfig().prices || {}); if (J) return console.log(JSON.stringify({ rates: card }));
    for (const [g, ps] of Object.entries(card)) for (const [p, r] of Object.entries(ps)) say(`${g.padEnd(10)} ${p.padEnd(10)} $${r.rate.toFixed(3)}/GPU-h${r.parts ? `  (capex ${r.parts.capex.toFixed(3)} + power ${r.parts.power.toFixed(3)} + opex ${r.parts.opex.toFixed(3)})` : '  (list)'}`);
    return;
  }
  if (cmd === 'focus-reconcile') return focusReconcile();
  if (cmd === 'focus-tokens') return focusTokens();
  const top = topOr(cmd === 'insights' ? 20 : 10), fmt = opt('format') || (J ? 'json' : 'text');
  if (cmd === 'report' && !FORMATS.includes(fmt)) throw new Error(`--format text, md, json or html (got ${fmt})`);
  const { c, L } = build();
  const ins = () => insights(L, { opts: c.thresholds, sizer: sizer(), models: c.models || {} });
  const bud = budgetsOf(L, c.budgets || {});
  const by = (opt('by') || 'org,team').split(',');
  if (cmd === 'report') {
    const I = ins();
    let s;
    if (fmt === 'json') s = JSON.stringify({ from: L.from, to: L.to, currency: L.currency, totals: L.totals, coverage: L.coverage, unallocated: L.unallocated, lostBases: L.lostBases, groups: loaded(L, groupBy(L, by)), budgets: bud, insights: I }, null, 1);
    else if (fmt === 'html') s = html(L, { by, ins: I, budgets: bud });
    else s = reportText(L, { by, ins: I, top, budgets: bud, md: fmt === 'md' });
    if (opt('out')) { fs.writeFileSync(opt('out'), s); if (!J) say(`wrote ${opt('out')}`); } else process.stdout.write(s.endsWith('\n') ? s : s + '\n');
    return;
  }
  if (cmd === 'insights') { const I = ins(); if (J) return console.log(JSON.stringify({ insights: I })); return say(reportText(L, { by, ins: I, top }).split(/\n(?=Where to save)/)[1] || 'nothing above the thresholds'); }
  if (cmd === 'showback') { const s = showbackCsv(L, { by: opt('by') ? by : undefined, period: opt('period') || 'month' }); if (opt('out')) { fs.writeFileSync(opt('out'), s); say(`wrote ${opt('out')}`); } else process.stdout.write(s); return; }
  if (cmd === 'focus') { const s = focusCsv(L, { account: opt('account') || 'gpu-ledger', provider: opt('provider-name') || 'On-premises' }); if (opt('out')) { fs.writeFileSync(opt('out'), s); say(`wrote ${opt('out')} (${s.split('\n').length - 2} rows)`); } else process.stdout.write(s); return; }
  throw new Error(`unknown command: ${cmd} (gpu-ledger --help)`);
}
function focusReconcile() {
  const list = k => (opt(k) || '').split(',').map(s => s.trim()).filter(Boolean);
  const bills = list('bill'), gws = list('gateway');
  if (!bills.length || !gws.length) throw new Error('focus-reconcile needs --bill FILE[,FILE] (the cloud bills\' FOCUS exports) and --gateway FILE[,FILE] (the gateway\'s, e.g. LiteLLM with FOCUS_FORMAT=csv)');
  const map = Object.fromEntries(list('map').map(x => { const i = x.indexOf('='); if (i < 1) throw new Error(`--map gatewayProvider=BillProvider (got ${x})`); return [x.slice(0, i).trim(), x.slice(i + 1).trim()]; }));
  const tol = opt('tolerance') == null ? 0.05 : Number(opt('tolerance'));
  if (!Number.isFinite(tol) || tol < 0) throw new Error(`--tolerance takes a share, e.g. 0.05 (got ${opt('tolerance')})`);
  const load = (f, side) => FR.normalize(FR.parseRows(read(f), f), { file: path.basename(f), side });
  const B = bills.map(f => load(f, 'bill')), G = gws.map(f => load(f, 'gateway'));
  const R = FR.reconcile(B, G, { map, tolerance: tol, period: opt('period') || 'day' });
  if (opt('emit')) {
    const rows = FR.allocation(B, G, R);
    fs.writeFileSync(opt('emit'), toCsv(FR.EMIT_COLUMNS, rows));
    R.emit = { file: opt('emit'), rows: rows.length, billed: Math.round(rows.reduce((a, r) => a + Number(r.BilledCost), 0) * 1e6) / 1e6 };
  }
  if (J) return console.log(JSON.stringify(R));
  say(FR.reconcileText(R));
  if (R.emit) say(`\nwrote ${R.emit.file}: ${R.emit.rows} row(s), ${R.emit.billed} billed (the bill's model rows, split by caller and model)`);
}
function focusTokens() {
  const list = k => (opt(k) || '').split(',').map(s => s.trim()).filter(Boolean);
  const bills = list('bill'), gws = list('gateway');
  if (!bills.length && !gws.length) throw new Error('focus-tokens needs --bill FILE[,FILE] (cloud or model providers\' FOCUS exports) and/or --gateway FILE[,FILE] (the gateway\'s, e.g. LiteLLM with FOCUS_FORMAT=csv)');
  const cost = opt('cost') || 'billed', by = opt('by') || 'provider', top = opt('top') == null ? 10 : Number(opt('top'));
  if (!FT.COSTS[cost]) throw new Error(`--cost billed or effective (got ${cost})`);
  if (!FT.BY[by]) throw new Error(`--by provider, principal or service (got ${by})`);
  if (!Number.isInteger(top) || top < 1) throw new Error(`--top takes a whole number, e.g. 10 (got ${opt('top')})`);
  const fmt = J ? 'json' : opt('format') || 'text';
  if (!['text', 'md', 'json'].includes(fmt)) throw new Error(`--format text, md or json (got ${fmt})`);
  const map = Object.fromEntries(list('map').map(x => { const i = x.indexOf('='); if (i < 1) throw new Error(`--map gatewayProvider=BillProvider (got ${x})`); return [x.slice(0, i).trim(), x.slice(i + 1).trim()]; }));
  const load = (f, side) => FT.normalize(FT.parseRows(read(f), f), { file: path.basename(f), side, cost, map });
  const R = FT.analyze([...bills.map(f => load(f, 'bill')), ...gws.map(f => load(f, 'gateway'))], { by, top, cost, from: opt('from'), to: opt('to') });
  if (fmt === 'json') return console.log(JSON.stringify(R));
  process.stdout.write(FT.tokensText(R, { md: fmt === 'md' }) + '\n');
}
main().catch(e => { if (J) console.log(JSON.stringify({ error: e.message })); else console.error(`error: ${e.message}`); process.exit(1); });
