#!/usr/bin/env node
// gpu-health: find unhealthy and wasted GPUs, suggest actions, and run them once approved.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { loadPlatformNodes } from '../src/platforms.mjs';
import { readSamples, samplesFromExporter, samplesFromCloudMonitoring } from '../src/ingest.mjs';
import { scrapeExporter, ScrapeError, urlLabel, badScrapeUrls } from '../src/scrape.mjs';
import { analyze } from '../src/analyze.mjs';
import { persistable } from '../src/health.mjs';
import { Store } from '../src/actions.mjs';
import { verify as verifyAudit, exportLog as exportAudit } from '../src/audit.mjs';
import { markdown, html, receipt } from '../src/report.mjs';
import { createServer, windowDays, MAX_WINDOW_DAYS } from '../src/server.mjs';
import { demoSamples, demoJobs, demoSteps, demoProbes, demoCluster, demoResults, demoMixed, demoHistory, toJsonl } from '../src/synth.mjs';
import { flakinessFromState, flakinessHtml, flakinessMarkdown, flakinessDigest, recordTransitions, recordResults } from '../src/flakiness.mjs';
import { metricsLint, metricsLintText, UsageError } from '../src/metrics-lint.mjs';
import { collectors, collectorsText } from '../src/collectors.mjs';
import { dcgmMigrate, dcgmMigrateText } from '../src/dcgm-migrate.mjs';
import { fabric, fabricText, readInputs } from '../src/fabric.mjs';
import { amdOperator, amdOperatorText } from '../src/amd-operator.mjs';
import { plan as acceptPlan, planText as acceptPlanText, checkDir as acceptCheck, checkText as acceptCheckText } from '../src/accept.mjs';

const HELP = `gpu-health — GPU health, efficiency and savings, with an approval queue for fixes

  gpu-health demo [--out DIR] [--mixed]            build a demo fleet with planted problems and analyze it
                                                   (--mixed: AMD, SambaNova and Cloud TPU nodes instead)
  gpu-health analyze --samples F[,F] --jobs F      analyze; writes STATE/analysis.json and updates the action queue
        [--prom F[,F]] [--cloud-monitoring F[,F]] [--vendor nvidia|amd|gaudi|sambanova|neuron] [--steps F] [--probes F] [--results F] [--cluster F] [--config F] [--days 7] [--now EPOCH]
        [--execute [--live]]                       also run actions the policy approves automatically
  gpu-health actions list [--status open|all|proposed|approved|executed|rejected]
  gpu-health actions approve ID... --by NAME      one approval; kinds in policy.approvals need that many different people
  gpu-health actions reject ID --by NAME [--reason TEXT]
  gpu-health actions execute [ID...] [--live]      run approved actions (dry-run unless --live AND policy.dryRun=false)
  gpu-health audit verify [--head HASH]            check the audit log's hash chain (exit 3 if broken)
  gpu-health audit export [--from T] [--to T] [--out F]   audit entries (JSON lines) in a window, with the chain head
  gpu-health report [--format md|html] [--out F]   report from the last analysis
  gpu-health receipt JOB                           what one job was given vs what it used
  gpu-health flakiness [--days 60] [--format html|md] [--out F] [--results F]
                                                   GPUs that keep failing, whether repairs hold, where failures cluster
  gpu-health serve [--port 8787] [--host 127.0.0.1] [--allow-live]   approval page (needs GPU_HEALTH_TOKENS or GPU_HEALTH_TOKEN)
  gpu-health watch --scrape URL[,URL] --jobs F [--interval 60] [--execute [--live]]   scrape exporters and analyze on a loop
  gpu-health metrics-lint FILE... [--scrape F[,F]] [--fail]
                                                   Grafana dashboards and Prometheus rules that upstream metric renames broke
                                                   (dcgm-exporter, Dynamo, OpenTelemetry GenAI token metrics)
                                                   (FILE: dashboard JSON, rule file or PrometheusRule YAML; --scrape: exporters'
                                                   /metrics text; --fail exits 3 on any error; see docs/METRICS-LINT.md)
  gpu-health dcgm-migrate FILE... [--out DIR] [--json]
                                                   rewrites DCGM 4.6/4.7 legacy field names to their canonical aliases in
                                                   dashboards, rule files and collector lists (prints the plan; --out writes
                                                   copies to DIR, inputs are never changed; the two fields whose alias has a
                                                   different value are left alone; see docs/COLLECTORS.md)
  gpu-health collectors FILE... [--scrape F[,F]] [--exporter-version V] [--fail]
                                                   which gpu-health checks the dcgm-exporter collector list leaves blind,
                                                   lines the exporter refuses and fields 4.8.4 removed (FILE: collector CSV,
                                                   ConfigMap, v1 config or dcgm-exporter manifest; see docs/COLLECTORS.md)
  gpu-health fabric FILE|DIR... [--host H] [--expect N] [--fail]
                                                   NVLink fabric health of rack-scale (NVL72) domains, per GPU and per domain:
                                                   registration, degraded bandwidth, unhealthy routes, split cliques, short
                                                   domains (FILE: nvidia-smi -q text or dcgm-exporter /metrics text; --fail
                                                   exits 3 when a GPU is degraded or not registered; see docs/FABRIC.md)
  gpu-health amd-operator FILE... [--k8s-version V] [--fail]
                                                   AMD GPU Operator DeviceConfigs, the Device Metrics Exporter config each
                                                   loads and the nodes each selects, against what operator v1.5.x and exporter
                                                   v1.5.x refuse or leave blind: DRA driver with the device plugin or before
                                                   v1.0.1, auto remediation where it is unvalidated or blind (FILE: DeviceConfig,
                                                   exporter ConfigMap or config.json, kubectl get nodes -o json; --fail exits 3
                                                   on any error; see docs/AMD-OPERATOR.md)
  gpu-health accept plan --sku S [--vendor nvidia|amd] [--node N] [--gpus N] [--diag-level 3] [--burn-in-level 4] [--format sh]
                                                   node acceptance: the commands to run on one drained node (DCGM or ROCm
                                                   diag, burn-in, NCCL/RCCL all-reduce, ibstat and port counters, kernel log);
                                                   prints them, never runs them (see docs/ACCEPTANCE.md)
  gpu-health accept check DIR [--sku S] [--vendor V] [--node N] [--gpus N] [--fail]
                                                   per-node pass, warn, fail, missing or unchecked per check from the outputs
                                                   (DIR: one node's files, or one subdirectory per node); --fail exits 3
                                                   unless every node passes

  Common: --state DIR (default ./gpu-health-state), --config F (JSON, merged over the defaults; see docs/CONFIG.md),
          --json (one JSON object on stdout, for scripts and LLM agents)`;

// Every flag a command reads. A flag not here (a typo, another tool's flag) used to be dropped without a word, and so was
// every `--flag=value`, so `actions list --state=DIR` read ./gpu-health-state; both are now read or refused. A flag in
// BOOL never takes the next argument, so `--json actions list` keeps its command and `--fail FILE` keeps its FILE.
const BOOL = new Set(['json', 'help', 'mixed', 'execute', 'live', 'allow-live', 'fail']);
const VALUE = new Set(['state', 'config', 'out', 'now', 'days', 'samples', 'jobs', 'prom', 'cloud-monitoring', 'vendor', 'steps',
  'probes', 'results', 'cluster', 'status', 'by', 'reason', 'head', 'from', 'to', 'format', 'port', 'host', 'scrape', 'interval',
  'exporter-version', 'expect', 'sku', 'node', 'gpus', 'diag-level', 'burn-in-level', 'k8s-version']);
const REPEAT = new Set(['scrape']); // may be given more than once; the values join as one comma list
function args(argv) {
  const o = { _: [] }, bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const eq = a.indexOf('='), k = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (BOOL.has(k)) { if (eq >= 0) bad.push(`--${k} takes no value`); else o[k] = true; continue; }
    if (!VALUE.has(k)) { bad.push(`unknown flag ${eq < 0 ? a : a.slice(0, eq)}`); continue; }
    const v = eq >= 0 ? a.slice(eq + 1) : argv[i + 1] != null && !argv[i + 1].startsWith('--') ? argv[++i] : '';
    if (v === '') bad.push(`--${k} needs a value`);
    else o[k] = REPEAT.has(k) && o[k] != null ? `${o[k]},${v}` : v;
  }
  if (bad.length) o.bad = bad;
  return o;
}
// The number flags, checked before any command reads a file or writes state. They used to go through `+v` unchecked:
// `analyze --now abc` analysed at NaN, so every GPU read as serving and the summary said 32 of 32 serving on the demo
// fleet that has 5 suspect and 1 quarantined; `--days abc` gave a window from null with effectiveUtil null and $0 of
// savings; `flakiness --days 0.5` crashed with "Cannot read properties of undefined"; `serve --port abc` stopped with
// Node.js's own message that does not name the flag; and `watch --interval abc` scraped and re-analysed back to back,
// since Node.js runs a timer whose delay is NaN, below 1 ms or above 2^31 - 1 ms after 1 ms
// (nodejs.org/api/timers.html, setInterval/setTimeout: "When delay is larger than 2147483647 or less than 1 or NaN, the
// delay will be set to 1"). All exited 0 except the last two. Each is now a usage error (exit 2) that names the flag.
//   --now       epoch seconds as plain digits (the wording `aiinfra enterprise` and `fleetops calibrate` use)
//   --days      flakiness: whole days 1..MAX_WINDOW_DAYS, as GET /api/flakiness?days= takes them (src/server.mjs);
//               analyze and watch: more than 0 days, at most MAX_WINDOW_DAYS (a fraction such as 0.5 still works there)
//   --interval  seconds from 1 to INTERVAL_MAX_S, the longest whole-second delay a Node.js timer keeps
//               (floor((2^31 - 1) / 1000)); the 1 s floor is this tool's own choice: a scrape loop faster than that
//               rereads the same exporter values
//   --port      a TCP port, 1..65535 (RFC 793's 16-bit port field; 0 would print an address nobody can open)
export const INTERVAL_MAX_S = Math.floor((2 ** 31 - 1) / 1000);
const DECIMAL = /^\d+(\.\d+)?$/;
export function numberFlagError(o, cmd) {
  const got = k => JSON.stringify(String(o[k]).slice(0, 32));
  if (o.now != null && !DECIMAL.test(o.now)) return `--now takes epoch seconds as plain digits, such as 1798030800 (got ${got('now')})`;
  if (o.days != null) {
    if (cmd === 'flakiness') { const d = windowDays(String(o.days)); if (d instanceof Error) return `--${d.message}`; }
    else if (!DECIMAL.test(o.days) || !(+o.days > 0) || +o.days > MAX_WINDOW_DAYS) return `--days takes a number of days more than 0 and at most ${MAX_WINDOW_DAYS}, such as 7 (got ${got('days')})`;
  }
  if (o.interval != null && (!DECIMAL.test(o.interval) || !(+o.interval >= 1) || +o.interval > INTERVAL_MAX_S)) return `--interval takes the seconds between scrapes, from 1 to ${INTERVAL_MAX_S} (about 24.8 days), such as 60 (got ${got('interval')})`;
  if (o.port != null && (!/^\d+$/.test(o.port) || !(+o.port >= 1 && +o.port <= 65535))) return `--port takes a TCP port from 1 to 65535, such as 8787 (got ${got('port')})`;
  return null;
}

let J = false;            // --json: print one JSON object at the end instead of text
const OUT = {};
const say = (...a) => { if (!J) console.log(...a); };
const read = f => fs.readFileSync(f, 'utf8');
const readJsonl = f => read(f).split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
const readJson = f => (f.endsWith('.jsonl') ? readJsonl(f) : JSON.parse(read(f)));
const list = v => (v && v !== true ? String(v).split(',').map(s => s.trim()).filter(Boolean) : []);
const $ = v => '$' + Math.round(v || 0).toLocaleString('en-US');

function config(o) { return loadPlatformNodes(loadConfig(o.config ? JSON.parse(read(o.config)) : {})); }
function stateDir(o) { return path.resolve(o.state && o.state !== true ? o.state : 'gpu-health-state'); }
function prevHealth(dir) { const f = path.join(dir, 'health.json'); return fs.existsSync(f) ? JSON.parse(read(f)) : { gpus: {} }; }
// executed releases feed back into health as results
function releaseResults(store) { return store.list('executed').filter(a => a.kind === 'release').map(a => ({ kind: 'release', node: a.node, gpu: a.gpu, t: a.executedAt, by: a.approvedBy })); }

function digest(a, store) { // what a person or an agent needs from one analysis
  const notServing = Object.values(a.health.gpus).filter(g => g.state !== 'serving' || g.stale)
    .map(g => ({ gpu: g.key, sku: g.sku, state: g.state, schedulable: g.schedulable, why: g.why, signals: (g.signals || []).map(x => x.key) }));
  return { summary: a.summary, breaker: a.health.breaker, gpusNotServing: notServing, recommendations: a.recommendations.map(r => ({ job: r.job, class: r.class, gpus: r.gpus, usage: r.usage, lever: r.lever, action: r.action, weekly: r.weekly, confidence: r.confidence, text: r.text })),
    risk: a.risk.filter(r => r.score >= 0.05).slice(0, 10), fragmentation: a.fragmentation, partitionPlan: a.partitionPlan, jobUsage: a.jobUsage, coverage: a.coverage,
    openActions: store.list('open').map(x => ({ id: x.id, kind: x.kind, target: x.target, mode: x.mode, status: x.status, severity: x.severity, weekly: x.weekly, reason: x.reason })) };
}

function printSummary(a, store) {
  if (J) { Object.assign(OUT, digest(a, store)); return; }
  const s = a.summary;
  console.log(`\n${s.gpus} GPUs · effective utilization ${Math.round((s.effectiveUtil || 0) * 100)}% · idle allocated ${Math.round(s.idleGpuHours)} GPU-h · potential savings ${$(s.weeklySavings)}/week (${s.gpusFreeable.toFixed(1)} GPUs)`);
  console.log(`states: ${Object.entries(s.states).map(([k, v]) => `${k} ${v}`).join(', ')}${a.health.breaker ? '  ⚠ monitoring circuit breaker tripped' : ''}`);
  const open = store.list('open');
  if (open.length) { console.log(`\nactions (${open.length} open):`); for (const x of open) console.log(`  ${x.status.padEnd(9)} ${x.mode.padEnd(7)} ${x.id}${x.weekly ? `  ≈${$(x.weekly)}/wk` : ''}\n            ${x.reason.slice(0, 150)}`); }
}

function runAnalysis(o, input) {
  const cfg = config(o), dir = stateDir(o);
  const store = new Store(dir);
  const results = [...(input.results || []), ...releaseResults(store)];
  const prev = prevHealth(dir);
  const a = analyze(Object.assign({}, input, { results, prev, cfg, windowDays: +(o.days || 7), now: o.now ? +o.now : input.now }));
  recordTransitions(dir, prev, a.health); // history for the flakiness view
  recordResults(dir, input.results);
  fs.writeFileSync(path.join(dir, 'health.json'), JSON.stringify(persistable(a.health), null, 1));
  fs.writeFileSync(path.join(dir, 'analysis.json'), JSON.stringify(a));
  store.merge(a.suggestions, cfg, a.generatedAt);
  return { a, cfg, dir, store };
}

async function execApproved(store, cfg, o, fleetSize, ids, now) {
  const live = !!o.live;
  if (live && cfg.policy.dryRun !== false) { const note = '--live given but policy.dryRun is not false in the config, so this is still a dry-run'; if (J) OUT.note = note; else console.log('note: ' + note); }
  const res = await store.execute(cfg, { ids, live, fleetSize, now });
  if (J) { OUT.executed = (OUT.executed || []).concat(res.map(r => ({ id: r.id, outcome: r.skipped ? 'skipped' : r.dryRun ? 'dry-run' : r.ok ? 'done' : 'failed', commands: r.commands, message: r.text, output: r.output }))); return res; }
  for (const r of res) {
    console.log(`\n${r.skipped ? 'SKIPPED' : r.dryRun ? 'DRY-RUN' : r.ok ? 'DONE' : 'FAILED'}  ${r.id}`);
    if (r.commands) for (const c of r.commands) console.log('  $ ' + c.join(' '));
    if (r.text) console.log('  message: ' + r.text);
    if (r.output && !r.dryRun) console.log('  ' + r.output.split('\n').join('\n  '));
    else if (r.skipped) console.log('  ' + r.output);
  }
  if (!res.length) console.log('nothing approved to execute');
  return res;
}

async function main() {
  const o = args(process.argv.slice(2));
  J = !!o.json;
  const cmd = o._[0];
  if (!cmd || o.help || cmd === 'help') return console.log(HELP);
  if (o.bad) throw new UsageError(`${o.bad.join('; ')} (gpu-health --help)`);
  const numErr = numberFlagError(o, cmd);
  if (numErr) throw new UsageError(`${numErr} (gpu-health --help)`);

  if (cmd === 'demo') {
    const out = path.resolve(o.out && o.out !== true ? o.out : 'gpu-health-demo');
    const data = path.join(out, 'data'); fs.mkdirSync(data, { recursive: true });
    const write = (n, v) => fs.writeFileSync(path.join(data, n), v);
    const now = o.now ? +o.now : Math.floor(Date.now() / 1000 / 600) * 600; // ends now, so approvals can be executed straight away
    const mixed = o.mixed ? demoMixed({ now }) : null;
    const jobs = mixed ? mixed.jobs : demoJobs(now), steps = mixed ? [] : demoSteps({ now }), probes = mixed ? [] : demoProbes({ now }), results = mixed ? mixed.results : demoResults({ now });
    const cluster = mixed ? null : demoCluster();
    write('samples.jsonl', toJsonl(mixed ? mixed.samples : demoSamples({ now }))); write('jobs.json', JSON.stringify(jobs, null, 1)); write('steps.jsonl', toJsonl(steps));
    write('probes.jsonl', toJsonl(probes)); write('results.jsonl', toJsonl(results)); if (cluster) write('cluster.json', JSON.stringify(cluster, null, 1));
    write('config.json', JSON.stringify({ pricePerGpuHour: { B200: 6.0, H200: 4.5, MI300X: 4.0, RDU: 5.0, v5p: 4.2, default: 4.0 } }, null, 1));
    o.state = path.join(out, 'state'); o.config = path.join(data, 'config.json');
    if (fs.existsSync(o.state)) fs.rmSync(o.state, { recursive: true });
    const hist = mixed ? { events: [], audit: [], results: [] } : demoHistory({ now }); // 60 days of earlier state changes, repairs and job failures, for the flakiness view
    fs.mkdirSync(o.state, { recursive: true });
    fs.writeFileSync(path.join(o.state, 'events.jsonl'), toJsonl(hist.events)); fs.writeFileSync(path.join(o.state, 'audit.jsonl'), toJsonl(hist.audit)); fs.writeFileSync(path.join(o.state, 'results.jsonl'), toJsonl(hist.results));
    const { a, store, dir, cfg } = runAnalysis(o, { samples: readSamples(read(path.join(data, 'samples.jsonl'))), jobs, steps, probes, results, cluster, now });
    fs.writeFileSync(path.join(out, 'report.md'), markdown(a, store.list()));
    fs.writeFileSync(path.join(out, 'report.html'), html(a, store.list()));
    const flaky = flakinessFromState(dir, cfg);
    fs.writeFileSync(path.join(out, 'flakiness.html'), flakinessHtml(flaky)); fs.writeFileSync(path.join(out, 'flakiness.md'), flakinessMarkdown(flaky));
    printSummary(a, store);
    say(`\nauto-approved actions, dry-run:`);
    await execApproved(store, cfg, {}, a.summary.gpus, null, a.generatedAt);
    OUT.files = { reportHtml: path.join(out, 'report.html'), reportMd: path.join(out, 'report.md'), flakinessHtml: path.join(out, 'flakiness.html'), state: dir, data: data };
    say(`\nwrote ${path.relative(process.cwd(), out)}/report.html, report.md and flakiness.html; state in ${path.relative(process.cwd(), dir)}`);
    say(`next: node tools/gpu-health.mjs actions list --state ${path.relative(process.cwd(), dir)}`);
    return;
  }

  if (cmd === 'analyze') {
    const samples = [], add = got => { for (const s of got) samples.push(s); }; // a spread throws past ~125,000 samples
    for (const f of list(o.samples)) add(readSamples(read(f)));
    const cfgIn = config(o);
    for (const f of list(o.prom)) add(samplesFromExporter(read(f), { t: o.now ? +o.now : undefined, vendor: o.vendor && o.vendor !== true ? o.vendor : undefined, vendors: cfgIn.vendors, mappings: cfgIn.ingest.mappings }));
    for (const f of list(o['cloud-monitoring'])) add(samplesFromCloudMonitoring(read(f)));
    if (!samples.length) throw new Error('give --samples (JSONL), --prom (exporter text) and/or --cloud-monitoring (Google Cloud Monitoring timeSeries JSON)');
    const input = { samples, jobs: o.jobs ? readJson(o.jobs) : [], steps: o.steps ? readJsonl(o.steps) : [], probes: o.probes ? readJsonl(o.probes) : [],
      results: o.results ? readJsonl(o.results) : [], cluster: o.cluster ? readJson(o.cluster) : null };
    const { a, store, cfg } = runAnalysis(o, input);
    printSummary(a, store);
    if (o.execute) await execApproved(store, cfg, o, a.summary.gpus, null, a.generatedAt);
    return;
  }

  if (cmd === 'actions') {
    const sub = o._[1] || 'list', store = new Store(stateDir(o)), cfg = config(o);
    if (sub === 'list') {
      const st = o.status === 'all' ? null : (o.status && o.status !== true ? o.status : 'open');
      const rows = store.list(st);
      if (J) { OUT.actions = rows; return; }
      if (!rows.length) return console.log('no actions');
      const pending = x => (x.status === 'proposed' && x.approvalsRequired > 1 ? `  (${(x.approvals || []).length} of ${x.approvalsRequired} approvals${(x.approvals || []).length ? `: ${x.approvals.map(p => p.by).join(', ')}` : ''})` : '');
      for (const x of rows) console.log(`${x.status.padEnd(10)} ${x.mode.padEnd(7)} ${x.id}${x.weekly ? `  ≈${$(x.weekly)}/wk` : ''}${x.approvedBy ? `  (approved by ${x.approvedBy})` : ''}${pending(x)}\n           ${x.reason}`);
      return;
    }
    if (sub === 'approve') {
      OUT.approved = [];
      for (const id of o._.slice(2)) {
        const x = store.approve(id, o.by === true ? '' : o.by, o.now ? +o.now : undefined, { cfg });
        OUT.approved.push(x);
        say(x.status === 'approved' ? `approved ${x.id} by ${x.approvedBy}` : `recorded ${o.by}'s approval of ${x.id}: ${x.approvals.length} of ${x.approvalsRequired}; it waits for ${x.approvalsRequired - x.approvals.length} more from someone else`);
      }
      return;
    }
    if (sub === 'reject') { const x = store.reject(o._[2], o.by === true ? '' : o.by, o.reason === true ? '' : o.reason); OUT.rejected = x; say(`rejected ${x.id}`); return; }
    if (sub === 'execute') {
      const f = path.join(stateDir(o), 'analysis.json');
      const fleet = fs.existsSync(f) ? JSON.parse(read(f)).summary.gpus : 0;
      const ids = o._.length > 2 ? o._.slice(2).map(String) : null;
      const res = await execApproved(store, cfg, o, fleet, ids, o.now ? +o.now : undefined);
      // An ID that ran nothing used to exit 0 like a run that worked, so a typo in a script's `actions execute ID`
      // read as success. Each such ID is now named, with why, and the command exits 1: the exit `actions approve` and
      // `actions reject` give for an ID with no action, and the refusal POST /api/actions/ID/execute already gives
      // (409) for an action that is not approved (src/server.mjs). An ID counts as having run when a result's id is
      // it or begins with it, which covers every action Store.execute picks for it.
      const unmatched = (ids || []).filter(i => !res.some(r => r.id === i || r.id.startsWith(i))).map(i => {
        const a = store.get(i);
        return { id: i, reason: !a ? 'no action has that id' : `${a.id} is ${a.status}, not approved` };
      });
      if (unmatched.length) { if (J) OUT.unmatched = unmatched; else for (const u of unmatched) console.error(`error: nothing ran for ${u.id}: ${u.reason}`); }
      process.exitCode = unmatched.length || res.some(r => !r.ok && !r.skipped) ? 1 : 0;
      return;
    }
    throw new Error(`unknown: actions ${sub}`);
  }

  if (cmd === 'audit') {
    const sub = o._[1] || 'verify', file = path.join(stateDir(o), 'audit.jsonl');
    if (sub === 'verify') {
      const r = verifyAudit(file, { head: o.head && o.head !== true ? String(o.head) : null });
      if (J) Object.assign(OUT, r);
      else {
        console.log(r.ok ? `audit log verifies: ${r.lines} lines (${r.chained} chained${r.legacy ? `, ${r.legacy} older lines covered by the chain` : ''}); head ${r.head || '(none)'}` : `audit log does NOT verify (${r.problems.length} problems):`);
        for (const p of r.problems) console.log(`  ✗ ${p}`);
        if (r.ok && r.head) console.log('keep the head somewhere else (a ticket, an evidence pack) and check it later with --head');
      }
      if (!r.ok) process.exitCode = 3;
      return;
    }
    if (sub === 'export') {
      const t = v => (v && v !== true ? (/^\d+$/.test(String(v)) ? +v : Math.floor(Date.parse(v) / 1000)) : null);
      const from = t(o.from), to = t(o.to);
      if ((o.from && !Number.isFinite(from)) || (o.to && !Number.isFinite(to))) throw new Error('--from and --to take unix seconds or an ISO time');
      const entries = exportAudit(file, { from, to }), v = verifyAudit(file);
      const lines = entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
      if (o.out && o.out !== true) { fs.writeFileSync(o.out, lines); say(`wrote ${entries.length} entries to ${o.out}; chain ${v.ok ? 'verifies' : 'does NOT verify'}, head ${v.head || '(none)'}`); }
      else if (!J) process.stdout.write(lines);
      if (J) Object.assign(OUT, { entries: entries.length, verified: v.ok, head: v.head, out: o.out && o.out !== true ? o.out : undefined });
      return;
    }
    throw new Error(`unknown: audit ${sub}`);
  }

  if (cmd === 'report' || cmd === 'receipt') {
    const dir = stateDir(o), f = path.join(dir, 'analysis.json');
    if (!fs.existsSync(f)) throw new Error(`no analysis in ${dir}; run analyze first`);
    const a = JSON.parse(read(f)), store = new Store(dir);
    if (cmd === 'receipt') {
      if (J) { OUT.job = a.jobUsage.find(x => x.job === o._[1]) || null; OUT.recommendation = a.recommendations.find(x => x.job === o._[1]) || null; return; }
      return process.stdout.write(receipt(a, o._[1]));
    }
    if (J) { Object.assign(OUT, digest(a, store)); return; }
    const text = o.format === 'html' ? html(a, store.list()) : markdown(a, store.list());
    if (o.out && o.out !== true) { fs.writeFileSync(o.out, text); console.log(`wrote ${o.out}`); } else process.stdout.write(text);
    return;
  }

  if (cmd === 'flakiness') {
    const f = flakinessFromState(stateDir(o), config(o), { days: o.days ? +o.days : undefined, now: o.now ? +o.now : undefined, results: o.results ? readJsonl(o.results) : [], jobs: o.jobs ? readJson(o.jobs) : undefined });
    if (J) { Object.assign(OUT, flakinessDigest(f)); return; }
    const text = o.format === 'html' ? flakinessHtml(f) : flakinessMarkdown(f);
    if (o.out && o.out !== true) { fs.writeFileSync(o.out, text); console.log(`wrote ${o.out}`); } else process.stdout.write(text);
    return;
  }

  if (cmd === 'serve') {
    const srv = createServer({ stateDir: stateDir(o), cfg: config(o), allowLive: !!o['allow-live'] });
    const port = +(o.port || 8787), host = o.host && o.host !== true ? o.host : '127.0.0.1';
    srv.listen(port, host, () => console.log(`approval page on http://${host}:${port}/ (state ${stateDir(o)})`));
    return;
  }

  if (cmd === 'watch') {
    const urls = list(o.scrape), every = +(o.interval || 60) * 1000, dir = stateDir(o), keepDays = +(o.days || 7);
    if (!urls.length) throw new Error('give --scrape with exporter URLs');
    const bad = badScrapeUrls(urls);
    if (bad.length) throw new UsageError(`--scrape takes http(s) URLs; entry ${bad.join(', ')} of ${urls.length} is not one`);
    fs.mkdirSync(dir, { recursive: true });
    const sf = path.join(dir, 'samples.jsonl');
    const tick = async () => {
      const t = Math.floor(Date.now() / 1000);
      const got = [];
      let failed = 0;
      for (const u of urls) {
        try {
          const before = got.length;
          got.push(...samplesFromExporter(await scrapeExporter(u), { t, vendor: o.vendor && o.vendor !== true ? o.vendor : undefined, vendors: config(o).vendors, mappings: config(o).ingest.mappings }));
          if (got.length === before) console.error(`scrape ${urlLabel(u)}: answered, but with no GPU metrics gpu-health reads (a GPU exporter's /metrics? --vendor forces one)`);
        } catch (e) { failed++; console.error(e instanceof ScrapeError ? e.message : `scrape ${urlLabel(u)}: ${e.message}`); }
      }
      fs.appendFileSync(sf, toJsonl(got));
      const all = readSamples(read(sf)).filter(s => s.t > t - keepDays * 86400);
      if (!all.length) throw new Error(`no samples: ${failed ? `${failed} of ${urls.length} scrapes failed (above)` : 'the exporters answered with no GPU metrics gpu-health reads'}`);
      if (all.length > got.length * 50) fs.writeFileSync(sf, toJsonl(all)); // trim old samples now and then
      const { a, store, cfg } = runAnalysis(o, { samples: all, jobs: o.jobs ? readJson(o.jobs) : [], cluster: o.cluster ? readJson(o.cluster) : null, now: t });
      console.log(`${new Date().toISOString()} ${got.length} samples${failed ? ` (${failed} of ${urls.length} scrapes failed)` : ''} · ${Object.entries(a.summary.states).map(([k, v]) => `${k} ${v}`).join(', ')} · ${store.list('open').length} open actions`);
      if (o.execute) await execApproved(store, cfg, o, a.summary.gpus, store.list('approved').filter(x => x.approvedBy === 'policy').map(x => x.id), t);
    };
    await tick();
    setInterval(() => tick().catch(e => console.error(e.message)), every);
    return;
  }
  if (cmd === 'metrics-lint') {
    const scrapes = list(o.scrape), files = o._.slice(1); // --scrape may repeat and take commas
    if (!files.length) throw new UsageError('give one or more Grafana dashboard JSON or Prometheus rule files\n\n  gpu-health metrics-lint FILE... [--scrape F[,F]] [--fail] [--json]');
    const load = f => { try { return { file: f, text: read(f) }; } catch (e) { throw new UsageError(`cannot read ${f}: ${e.code || e.message}`); } };
    const r = metricsLint({ files: files.map(load), scrapes: scrapes.map(load) });
    if (J) Object.assign(OUT, r); else process.stdout.write(metricsLintText(r));
    if (o.fail && r.summary.errors) process.exitCode = 3;
    return;
  }

  if (cmd === 'dcgm-migrate') {
    const files = o._.slice(1);
    if (!files.length) throw new UsageError('give one or more Grafana dashboards, Prometheus rule files or collector lists\n\n  gpu-health dcgm-migrate FILE... [--out DIR] [--json]');
    const load = f => { try { return { file: f, text: read(f) }; } catch (e) { throw new UsageError(`cannot read ${f}: ${e.code || e.message}`); } };
    const r = dcgmMigrate({ files: files.map(load) });
    if (o.out && o.out !== true) {
      const dir = path.resolve(o.out);
      fs.mkdirSync(dir, { recursive: true });
      for (const [i, f] of r.outputs.entries()) {
        const dest = path.join(dir, path.basename(f.file));
        if (path.resolve(f.file) === dest) throw new UsageError(`--out is the directory ${f.file} is in: write the copies somewhere else, the inputs are never changed`);
        fs.writeFileSync(dest, f.text);
        r.files[i].wrote = dest;
      }
    }
    if (J) Object.assign(OUT, r); else process.stdout.write(dcgmMigrateText(r) + (o.out && o.out !== true ? `\nwrote ${r.files.filter(f => f.wrote).length} file${r.files.length === 1 ? '' : 's'} to ${path.resolve(o.out)}\n` : ''));
    return;
  }

  if (cmd === 'collectors') {
    const scrapes = list(o.scrape), files = o._.slice(1);
    if (!files.length) throw new UsageError('give one or more collector CSVs, ConfigMaps, v1 exporter configs or dcgm-exporter manifests\n\n  gpu-health collectors FILE... [--scrape F[,F]] [--exporter-version V] [--fail] [--json]');
    const load = f => { try { return { file: f, text: read(f) }; } catch (e) { throw new UsageError(`cannot read ${f}: ${e.code || e.message}`); } };
    const r = collectors({ files: files.map(load), scrapes: scrapes.map(load), exporterVersion: o['exporter-version'] ?? null, vendors: config(o).vendors, mappings: config(o).ingest.mappings });
    if (J) Object.assign(OUT, r); else process.stdout.write(collectorsText(r));
    if (o.fail && r.summary.errors) process.exitCode = 3;
    return;
  }

  if (cmd === 'fabric') {
    const paths = o._.slice(1);
    if (!paths.length) throw new UsageError('give nvidia-smi -q text or dcgm-exporter /metrics text: files or directories\n\n  gpu-health fabric FILE|DIR... [--host H] [--expect N] [--fail] [--json]');
    const { files, skipped } = readInputs(paths);
    const r = fabric({ files, skipped, host: o.host != null ? String(o.host) : null, expect: o.expect ?? null, cfg: config(o) });
    if (J) Object.assign(OUT, r); else process.stdout.write(fabricText(r));
    if (o.fail && !r.summary.ok) process.exitCode = 3;
    return;
  }

  if (cmd === 'amd-operator') {
    const files = o._.slice(1);
    if (!files.length) throw new UsageError('give one or more DeviceConfig, Device Metrics Exporter config or Node files\n\n  gpu-health amd-operator FILE... [--k8s-version V] [--fail] [--json]');
    const load = f => { try { return { file: f, text: read(f) }; } catch (e) { throw new UsageError(`cannot read ${f}: ${e.code || e.message}`); } };
    const r = amdOperator({ files: files.map(load), k8sVersion: o['k8s-version'] ?? null });
    if (J) Object.assign(OUT, r); else process.stdout.write(amdOperatorText(r));
    if (o.fail && r.summary.errors) process.exitCode = 3;
    return;
  }

  if (cmd === 'accept') {
    const sub = o._[1];
    const val = (k, what) => { if (o[k] === true) throw new UsageError(`--${k} takes ${what}`); return o[k] != null ? String(o[k]) : null; };
    if (sub === 'plan') {
      const p = acceptPlan({ sku: val('sku', 'a SKU such as H100 or MI300X'), vendor: val('vendor', 'nvidia or amd'), node: val('node', 'a node name'), gpus: val('gpus', 'a number of GPUs'),
        diagLevel: val('diag-level', 'a DCGM run level, 1-4') ?? 3, burnInLevel: val('burn-in-level', 'a DCGM run level, 1-4') ?? 4, cfg: config(o) });
      if (J) Object.assign(OUT, p); else process.stdout.write(o.format === 'sh' ? p.script : acceptPlanText(p));
      return;
    }
    if (sub === 'check') {
      const dirs = o._.slice(2);
      if (dirs.length !== 1) throw new UsageError('give one directory: the outputs of one node, or one subdirectory per node\n\n  gpu-health accept check DIR [--sku S] [--vendor V] [--node N] [--gpus N] [--fail] [--json]');
      const r = acceptCheck(dirs[0], { sku: val('sku', 'a SKU such as H100 or MI300X'), vendor: val('vendor', 'nvidia or amd'), node: val('node', 'a node name'), gpus: val('gpus', 'a number of GPUs'), cfg: config(o) });
      if (J) Object.assign(OUT, r); else process.stdout.write(acceptCheckText(r));
      if (o.fail && !r.summary.ok) process.exitCode = 3;
      return;
    }
    throw new UsageError('accept plan --sku S, or accept check DIR (see --help)');
  }

  throw new Error(`unknown command ${cmd}\n\n${HELP}`);
}

const self = fileURLToPath(import.meta.url);
// realpath: npm installs bins as symlinks, so argv[1] is the link, not this file
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(self)) {
  main().then(() => { if (J && Object.keys(OUT).length) console.log(JSON.stringify(OUT, null, 1)); })
    .catch(e => { if (J) console.log(JSON.stringify({ error: e.message })); else console.error('error: ' + e.message); process.exit(e.exitCode || 1); });
}
