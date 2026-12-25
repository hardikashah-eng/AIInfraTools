#!/usr/bin/env node
// harness-ledger: where agent harnesses waste model resources, across harnesses. See README.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { importText, importAll, detect, IMPORTERS, tracelabCall } from '../src/importers.mjs';
import { rows as mooncakeRows, reuseCurve, routing, toMooncake } from '../src/mooncake.mjs';
import { dedupe, parseTime } from '../src/record.mjs';
import { ledger, text, loadOutcomes } from '../src/ledger.mjs';
import { DEFAULT_PRICES } from '../src/prices.mjs';
import { html } from '../src/html.mjs';
import { demoInputs } from '../src/demo.mjs';
import { tasksFromSwebench, tasksFromRows, tasksFromCsv, outcomeReport, outcomeText } from '../src/outcomes.mjs';
import { economics, economicsText } from '../src/economics.mjs';
import { fromRest as opencostRest, fromPrometheus as opencostProm, toSelfHostPrice } from '../src/opencost.mjs';
import { profile, profileText, CLASSES } from '../src/profile.mjs';
import { doctor, doctorText, parseRequests } from '../src/doctor.mjs';
import { prefixCacheFromProm } from '../src/engine-metrics.mjs';
import { advise, adviseText, GOALS } from '../src/advise.mjs';
import { assess, assessText, assessMarkdown, adviseMarkdown } from '../src/assess.mjs';
import * as Sg from '../src/suggest.mjs';
import { lintFile, lintReport, lintText, lintMarkdown, EXT as LINT_EXT } from '../src/lint.mjs';
import { mixedWorkload, demoRequests, demoEngineMetrics, DEMO_CLASS_MAP } from '../src/workload-demo.mjs';

const HELP = `harness-ledger: where agent harnesses waste model resources (tokens, dollars, GPU time), across harnesses.

  harness-ledger scan [--since 7d] [--claude DIR] [--codex DIR]       find local Claude Code and Codex logs and report on them
  harness-ledger report PATH… [options]                              report on logs, traces or exports (files or folders)
  harness-ledger import PATH… [--format F] --out calls.jsonl         convert to llm_call records (counts only, safe to share)
  harness-ledger outcomes PATH… [--json]                             outcome-labelled task runs (SWE-bench per_instance_details.json,
                                                                     or tasks as JSON/CSV): cost per success, spend on failures, call caps
  harness-ledger economics PATH… [--outcomes FILE] [self-host options] [--json]   cost per resolved task, fixes ranked by
                                                                     what they save per resolved task, and self-host vs API
  harness-ledger assess PATH… [--goals ttft,cost] [options] [--md|--json]   one report: workload classes and token ratios,
                                                                     the prefix-cache doctor, and the optimizer per goal
  harness-ledger profile PATH… [--class-map FILE]                    workload classes (critical, realtime, agentic, reasoning,
                                                                     batch): token ratios, what bounds each, what to change
  harness-ledger doctor PATH… [--requests FILE] [--engine-metrics FILE|URL]   why the prefix cache misses, and what to change
  harness-ledger advise PATH… --goal ttft|tpot|e2e|cost|gpus|throughput [--apply IDS] [--fail-if COND]
                                                                     every change across the stack that moves the goal, the
                                                                     best combinations, and a dry run of the ones you pick
  harness-ledger suggest PATH… [--watch S] [--store DIR] [--slack URL] [--lark URL] [--langfuse] [--live]
                                                                     the changes worth making, raised once and remembered;
                                                                     suggest list | accept | dismiss | snooze ID [--for 7d]
  harness-ledger lint PATH… [--md|--json] [--fail]                    prompt templates and request bodies that will miss the prefix
                                                                     cache (a per-call value before static text); --fail exits 3
  harness-ledger mooncake TRACE… [--sim-replicas N --cache-tokens T]  a Mooncake trace's prefix reuse by cache size, and random
                                                                     vs prefix-aware routing across replicas
  harness-ledger mooncake --requests FILE --out trace.jsonl          request bodies → a Mooncake trace (no text; for AIPerf)
  harness-ledger demo [--html FILE] [--json]                         three harnesses and a vLLM fleet, synthetic
  harness-ledger formats                                             what it reads

Inputs (detected from the file; --format to force):
  claude-code   Claude Code transcripts: ~/.claude/projects/<project>/*.jsonl (subagents included)
  codex         Codex CLI/IDE rollouts: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
  otel          OpenTelemetry GenAI or OpenInference spans: OTLP JSON or one span per line (any instrumented harness)
  langfuse      Langfuse observation exports (JSON or JSON lines)
  tracelab      the TraceLab coding-agent trace (syfi_coding_trace.jsonl.gz: Claude Code and Codex, streamed)
  trajectory    agent trajectories with full message lists (SWE-agent, OpenHands; datasets exported to JSON lines):
                one call per assistant message, tokens estimated, ideal prefix-cache accounting, synthetic timing
                (--step-gap S); their request bodies feed the prefix-cache doctor automatically
  mooncake      Mooncake-format serving traces (timestamp, input_length, output_length, hash_ids): cache hits from a
                cache of --cache-tokens (unbounded by default); --sim-replicas N simulates the engine's hit rate
  calls.jsonl   llm_call records written by "import"

Report options:
  --prices FILE        $/M tokens per model (input, cacheRead, cacheWrite, output, tier, downshift); defaults are examples;
                       --prices relative prices every model in the same units (cache read 0.1, write 1.25, output 5)
  --engine FILE        the serving engine's OTLP traces (vLLM llm_request spans) to charge self-hosted calls GPU time
  --replicas FILE      { "<pod>": { "gpus": 8, "gpuType": "H100", "rate": 2.5 } } or gpu-ledger usage records
  --gpu-prices FILE    gpu-ledger's price file, for replicas without a rate
  --outcomes FILE      session → success/failure (JSON object or CSV session,outcome): cost per successful task
  --since 7d|ISO       only calls after this    --harness NAME   label OTel/Langfuse input
  --cache-ttl S (300)  --big-result TOKENS (8000)   --json   --html FILE   --calls-out FILE

Economics options (with the report options above):
  --self-host-model ID --gpu ID      an open model and GPU from the Inference Sizer catalog (deepseek-v3 on H200, …): the
                                     same workload sized for the busiest day's peak (compute and KV working set)
  --ttft MS (2000) --tpot MS (50)    the targets it is sized for; --no-spare drops the sizer's spare node
  --kv-offload [--cpu-kv-gb 375] [--pcie-gbs 64]   hold the KV working set beyond HBM in host memory, reloaded over PCIe,
                                     when a reload fits the TTFT target and PCIe has room
  --calibration FILE                 measured engine efficiencies (fleetops calibrate, or a promoted shadow upgrade's
                                     <store>/calibration/sizer.json) instead of spec-sheet defaults
  --gpu-rate $/GPU-h                 what a GPU-hour costs you: monthly cost, which is cheaper, and the volume where it flips
  --self-host-success-rate R         the open model's task success rate (e.g. from SWE-bench); --api-success-rate R when
                                     there are no outcomes; --token-scale K when the open model makes K× the calls per task
  --self-host-price FILE             measured self-host prices instead of sizing: { input, cacheRead?, output } $ per M tokens
  --opencost FILE|URL                OpenCost's measured cost per token instead: its /inferenceCost/total answer (a saved file,
                                     or the OpenCost URL), or --opencost-prom URL for its llm_cost_per_million_tokens gauges;
                                     --opencost-model NAME --opencost-namespace NS pick the deployment (allocation basis)
  --days N | --tasks-per-day N       the period the input covers, or the volume to plan for
  --unit-price $ (with --prices relative)   dollars per relative unit (a million fresh input tokens) for the break-even
  --demo                             the synthetic demo input

Assess, profile, doctor and advise options (with the report options above):
  --class-map FILE      { "critical": ["harness:payments-agent", "agent:billing*"], "batch": ["session:nightly-*"] }; or
                        --critical / --realtime / --agentic / --reasoning / --batch with comma-separated field:glob patterns
  --requests FILE       request bodies, one JSON per line ({ t, session, request }): which part of the prompt breaks the cache
                        (the bodies are read for hashes; nothing is written out)
  --engine-metrics FILE|URL   the engine's Prometheus metrics (vLLM, SGLang): its own prefix-cache hit rate
  --model ID --gpu ID   self-hosted: the open model and GPU (Inference Sizer catalog) the fleet runs; --gpus N its size
                        (default: what the sizer needs for --ttft/--tpot); --wprec bf16|fp8|fp4 --kvprec bf16|fp8 what it
                        runs today; --spec-on when it already decodes speculatively; --gpu-rate $/GPU-h
  --alt-gpus IDS --alt-models IDS   other GPUs and models to price (default: the next GPUs up from the same vendor)
  --spec-accept 0.7 --spec-tokens 3   speculative decoding assumptions    --batch-discount 0.5   a provider's batch price cut
  --max-cost-increase 0.2   the best combination may raise cost by at most this share
  --apply IDS           dry run of these changes (comma-separated ids from the menu); --out FILE writes the change set
  --fail-if COND        with --apply: exit 3 when the dry run moves a metric past a bound ("ttft>+5%,cost>+0%,gpus>16")
  --md                  Markdown (for a CI job summary or a PR comment)

Suggest options (with the assess options above):
  --state FILE          what was raised, accepted, dismissed or snoozed (default ~/.aiinfra/suggestions.json, or $AIINFRA_STATE);
                        --no-state lists every current suggestion without reading or writing it
  --min-gain 0.05       raise a change that moves a goal by at least this share; one raised before comes back when it grows by half
  --watch S             re-read the inputs and re-run every S seconds (with --since 24h for a rolling window)
  --all                 print every open suggestion, not only the new ones
  --jsonl FILE          append the new ones to a file      --store DIR   write them to a fleetops store (Grafana's suggestions panel)
  --slack URL | --lark URL   a Slack incoming webhook or a Lark/Feishu custom bot (or --slack with $SLACK_WEBHOOK_URL, --lark with
                        $LARK_WEBHOOK_URL); --link URL adds a button to it (your Grafana dashboard)
  --langfuse            a comment on the Langfuse sessions each suggestion is about ($LANGFUSE_HOST, $LANGFUSE_PUBLIC_KEY,
                        $LANGFUSE_SECRET_KEY; --langfuse-project ID)
  --live                actually send to Slack, Lark and Langfuse (without it they are dry runs that say what they would send)
`;

// ~ and ~/… mean the home folder on every OS (Windows' Command Prompt and PowerShell don't expand it themselves)
export const expandHome = p => (typeof p === 'string' && (p === '~' || /^~[\\/]/.test(p)) ? path.join(os.homedir(), p.slice(2)) : p);
function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const [k, v] = a.slice(2).split('='); if (v != null) o[k] = v; else if (argv[i + 1] != null && !argv[i + 1].startsWith('--')) o[k] = argv[++i]; else o[k] = true; }
    else o._.push(a);
  }
  return o;
}
const read = f => { const b = fs.readFileSync(f); return (f.endsWith('.gz') ? zlib.gunzipSync(b) : b).toString('utf8'); };
const readJson = f => JSON.parse(read(f));
function walk(p, out = []) {
  const st = fs.statSync(p);
  if (st.isDirectory()) { for (const e of fs.readdirSync(p)) if (!e.startsWith('.') || e === '.claude' || e === '.codex') walk(path.join(p, e), out); }
  else if (/\.(jsonl|json|ndjson)(\.gz)?$/.test(p)) out.push(p);
  return out;
}
function since(v) {
  if (!v) return -Infinity;
  const m = String(v).match(/^(\d+(?:\.\d+)?)([hdw])$/); if (m) return Date.now() / 1000 - Number(m[1]) * { h: 3600, d: 86400, w: 604800 }[m[2]];
  const t = parseTime(v); if (!Number.isFinite(t)) throw new Error(`--since: can't read ${v}`); return t / 1000; // no zone: UTC
}

// Large line-per-call traces (TraceLab is 650 MB inflated) are streamed instead of read whole.
async function streamLines(f, each) {
  const s = fs.createReadStream(f), rl = readline.createInterface({ input: f.endsWith('.gz') ? s.pipe(zlib.createGunzip()) : s, crlfDelay: Infinity });
  for await (const l of rl) { if (!l.trim()) continue; let o; try { o = JSON.parse(l); } catch { continue; } each(o); }
}
function head(f, n = 65536) {
  const fd = fs.openSync(f, 'r'), b = Buffer.alloc(n), k = fs.readSync(fd, b, 0, n, 0); fs.closeSync(fd);
  if (!f.endsWith('.gz')) return b.subarray(0, k).toString('utf8');
  try { return zlib.gunzipSync(b.subarray(0, k), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8'); } catch { return ''; }
}
async function load(paths, o) {
  const files = paths.flatMap(p => walk(p)), calls = [], skipped = [], requests = [], mooncake = [];
  for (const f of files) {
    if ((o.format || detect(head(f), f)) === 'tracelab') { await streamLines(f, x => { const c = x && x.input_tokens_total != null && tracelabCall(x); if (c) calls.push(c); }); continue; }
    const txt = read(f);
    if (/^\s*\{"kind":"llm_call"/.test(txt)) { for (const l of txt.split(/\r?\n/)) if (l.trim()) calls.push(JSON.parse(l)); continue; }
    const kind = o.format || detect(txt, f);
    if (!kind) { skipped.push(f); continue; }
    try {
      const r = importAll(txt, { kind, file: f, harness: o.harness, model: o.model || undefined, cacheTokens: o['cache-tokens'] ? Number(o['cache-tokens']) : undefined, stepGapS: o['step-gap'] ? Number(o['step-gap']) : undefined });
      for (const c of r.calls) calls.push(c); for (const q of r.requests) requests.push(q); // a spread throws past ~125,000
      if (kind === 'mooncake') for (const m of mooncakeRows(txt)) mooncake.push(m);
    } catch (e) { skipped.push(`${f} (${e.message})`); }
  }
  const from = since(o.since);
  return { calls: dedupe(calls).filter(c => c.t == null || c.t >= from), files: files.length, skipped, requests, mooncake };
}

function report(calls, o, extra = {}) {
  if (!calls.length) { process.stderr.write('harness-ledger: no model calls found in the input\n'); return 1; }
  const opts = { prices: o.prices === 'relative' ? 'relative' : o.prices ? readJson(o.prices) : DEFAULT_PRICES, outcomes: extra.outcomes || loadOutcomes(o.outcomes ? read(o.outcomes) : null),
    engineSpans: extra.engine || (o.engine ? read(o.engine) : null), replicas: extra.replicas || (o.replicas ? readJson(o.replicas) : null), gpuPrices: o['gpu-prices'] ? readJson(o['gpu-prices']) : {} };
  if (o['cache-ttl']) opts.cacheTtlS = Number(o['cache-ttl']);
  if (o['big-result']) opts.bigResultTokens = Number(o['big-result']);
  const r = ledger(calls, opts);
  if (o['calls-out']) fs.writeFileSync(o['calls-out'], r.calls.map(c => JSON.stringify(c)).join('\n') + '\n');
  if (o.html) { fs.writeFileSync(o.html, html(r.report)); process.stderr.write(`wrote ${o.html}\n`); }
  if (o.json) process.stdout.write(JSON.stringify({ ...r.report, findings: o.findings ? r.findings : undefined }, null, 2) + '\n');
  else if (!o.html || o.text) process.stdout.write(text(r.report));
  return 0;
}

function classMapOf(o) {
  const m = o['class-map'] ? readJson(o['class-map']) : {};
  for (const c of CLASSES) if (o[c] && o[c] !== true) m[c] = [].concat(m[c] || [], String(o[c]).split(',').map(x => x.trim()).filter(Boolean));
  return Object.keys(m).length ? m : null;
}
async function engineMetrics(src) {
  if (!src) return null;
  const s = String(src);
  let txt;
  if (/^https?:\/\//.test(s)) {
    const url = /\/metrics\/?$/.test(s) ? s : `${s.replace(/\/$/, '')}/metrics`;
    // an error page (a 503 from a proxy in front of the engine, a 404 from the wrong port) is not metrics: say its status,
    // not "no metrics"; the URL is shown without user:password or query, which can carry credentials
    const shown = URL.canParse(url) ? (u => `${u.origin}${u.pathname}`)(new URL(url)) : 'the URL given';
    const r = await fetch(url).catch(e => { throw new Error(`--engine-metrics: cannot reach ${shown} (${(e.cause && (e.cause.code || e.cause.message)) || String(e.message).split(url).join(shown)})`); });
    if (!r.ok) throw new Error(`--engine-metrics: HTTP ${r.status}${r.statusText ? ` ${r.statusText}` : ''} from ${shown}`);
    txt = await r.text();
  } else txt = read(s);
  const m = prefixCacheFromProm(txt);
  if (!m) throw new Error(`--engine-metrics: no prefix-cache metrics in ${s}`);
  return m;
}
const list = v => (v && v !== true ? String(v).split(',').map(x => x.trim()).filter(Boolean) : undefined);
async function optimizeCmd(cmd, paths, o) {
  const P = await prepare(cmd, paths, o); if (typeof P === 'number') return P;
  const { r, opts, classMap, cacheTtlS, requests, server, model, gpu } = P;
  return optimizeOut(cmd, o, { r, opts, classMap, cacheTtlS, requests, server, model, gpu });
}
async function prepare(cmd, paths, o) {
  let calls, requests = null, server = null, classMap = classMapOf(o);
  if (o.demo) { calls = mixedWorkload(); requests = parseRequests(demoRequests().map(x => JSON.stringify(x)).join('\n')); server = o['self-host'] || o.model || o.gpu ? prefixCacheFromProm(demoEngineMetrics()) : null; classMap = classMap || DEMO_CLASS_MAP; }
  else {
    if (!paths.length) { process.stderr.write(`harness-ledger ${cmd}: give files or folders (or --demo)\n`); return 2; }
    const L = await load(paths, o); calls = L.calls;
    if (L.requests.length) requests = parseRequests(L.requests.map(x => JSON.stringify(x)).join('\n'));
    // a Mooncake trace with --replicas: what those replicas get under random routing is the "engine" hit rate, and
    // the traces' own reuse (unbounded cache) is what prefix routing could reach
    if (L.mooncake.length && o['sim-replicas']) {
      const R = routing(L.mooncake, { replicas: Number(o['sim-replicas']), cacheTokensPerReplica: o['cache-tokens'] ? Number(o['cache-tokens']) : 4e6 });
      server = { engine: `simulated: ${R.replicas} replicas, random routing`, hitRate: R.random, prefixRouting: R.prefix };
    }
  }
  if (!calls.length) { process.stderr.write('harness-ledger: no model calls found in the input\n'); return 1; }
  if (o.requests) requests = parseRequests(read(o.requests));
  if (o['engine-metrics']) server = await engineMetrics(o['engine-metrics']);
  const cacheTtlS = o['cache-ttl'] ? Number(o['cache-ttl']) : 300;
  const lopts = { outcomes: loadOutcomes(o.outcomes ? read(o.outcomes) : null), cacheTtlS, bigResultTokens: o['big-result'] ? Number(o['big-result']) : undefined };
  let r = ledger(calls, { ...lopts, prices: o.prices === 'relative' ? 'relative' : o.prices ? readJson(o.prices) : DEFAULT_PRICES });
  // most calls on models the example price table doesn't list (a model newer than it): price them relatively, so cost
  // changes still come out right as shares, rather than every change saving $0
  const T0 = r.report.totals;
  if (!o.prices && T0.calls && T0.unpricedCalls / T0.calls > 0.5) {
    r = ledger(calls, { ...lopts, prices: 'relative' });
    if (!o.json) process.stderr.write(`note: no example price for ${(T0.unpricedModels || []).slice(0, 3).join(', ')}${T0.unpricedModels && T0.unpricedModels.length > 3 ? '…' : ''}: costs are in relative units (--prices FILE for dollars)\n`);
  }
  const n = k => (o[k] != null && o[k] !== true ? Number(o[k]) : undefined);
  const model = o.model || o['self-host-model'] || (o.demo && o['self-host'] ? 'deepseek-v3' : undefined), gpu = o.gpu || (o.demo && o['self-host'] ? 'H200' : undefined);
  const opts = { classMap, cacheTtlS, requests, server, model, gpu, fleetGpus: n('gpus'), ttft: n('ttft'), tpot: n('tpot'), gpuRate: n('gpu-rate'), wprec: o.wprec, kvprec: o.kvprec, specOn: !!o['spec-on'],
    altGpus: list(o['alt-gpus']), altModels: list(o['alt-models']), specAccept: n('spec-accept'), specTokens: n('spec-tokens'), batchDiscount: n('batch-discount'), maxCostIncrease: n('max-cost-increase'),
    days: n('days'), calibration: o.calibration ? readJson(o.calibration) : undefined, toolKeep: n('tool-keep'), bigResult: n('big-result') };
  for (const k of Object.keys(opts)) if (opts[k] === undefined) delete opts[k];
  return { r, opts, classMap, cacheTtlS, requests, server, model, gpu };
}
function optimizeOut(cmd, o, { r, opts, classMap, cacheTtlS, requests, server, model, gpu }) {
  const out = (j, txt, md) => process.stdout.write(o.json ? JSON.stringify(j, null, 1) + '\n' : o.md && md ? md : txt);
  if (cmd === 'profile') { const P = profile(r.calls, { classMap, cacheTtlS }); out(P, profileText(P)); return 0; }
  if (cmd === 'doctor') {
    const D = doctor(r.calls, r.findings, { requests, engine: server, cacheTtlS });
    if (D.server && D.hit.all) { D.server.potential = D.hit.all.hit; D.server.gap = D.server.potential - D.server.hitRate; }
    out(D, doctorText(D)); return 0;
  }
  if (cmd === 'assess') {
    const goals = list(o.goals) || (model || gpu ? ['ttft', 'tpot', 'cost'] : ['ttft', 'cost']);
    const bad = goals.filter(g => !GOALS[g]); if (bad.length) { process.stderr.write(`--goals: ${bad.join(', ')}: one of ${Object.keys(GOALS).join(', ')}\n`); return 2; }
    const A = assess(r, { ...opts, goals });
    if (o.out) fs.writeFileSync(o.out, JSON.stringify(A, null, 1) + '\n');
    out(A, assessText(A), assessMarkdown(A)); return 0;
  }
  const goal = o.goal && o.goal !== true ? String(o.goal) : 'ttft';
  if (!GOALS[goal]) { process.stderr.write(`--goal: one of ${Object.keys(GOALS).join(', ')}\n`); return 2; }
  if (o['fail-if'] && !o.apply) { process.stderr.write('--fail-if needs --apply (the changes to check)\n'); return 2; }
  const apply = o.apply === true ? 'best' : o.apply;
  let R = advise(r.calls, r.report, r.findings, { ...opts, goal });
  if (apply) R = advise(r.calls, r.report, r.findings, { ...opts, goal, apply: apply === 'best' ? R.bundles.best.levers : apply === 'safe' ? R.bundles.safe.levers : list(apply), failIf: o['fail-if'] });
  if (o.out && R.dryRun) fs.writeFileSync(o.out, JSON.stringify({ kind: 'harness-ledger.changes', goal, applied: R.dryRun.applied, before: R.dryRun.before, after: R.dryRun.after, changes: R.dryRun.changes, next: R.dryRun.next, gate: R.gate || null }, null, 1) + '\n');
  out(R, adviseText(R), adviseMarkdown(R));
  return R.gate && !R.gate.pass ? 3 : 0;
}

// suggest: assess, keep what is worth raising, raise it once, remember the answer
async function suggestCmd(paths, o) {
  const stateFile = o.state && o.state !== true ? String(o.state) : Sg.defaultStatePath(), sub = paths[0];
  if (['list', 'accept', 'dismiss', 'snooze', 'reopen'].includes(sub)) {
    const st = Sg.loadState(stateFile);
    if (sub === 'list') {
      const items = Object.entries(st.items).map(([id, it]) => ({ id, ...it }));
      if (o.json) { process.stdout.write(JSON.stringify({ kind: 'harness-ledger.suggestions', state: stateFile, items }, null, 1) + '\n'); return 0; }
      process.stdout.write(items.length ? items.map(it => `${it.id}  ${it.status.padEnd(9)} ${it.title || it.change}${it.until ? `  (until ${new Date(it.until * 1000).toISOString().slice(0, 10)})` : ''}`).join('\n') + '\n' : `no suggestions in ${stateFile}\n`);
      return 0;
    }
    if (!paths[1]) { process.stderr.write(`harness-ledger suggest ${sub} ID [--by NAME] [--for 7d] [--note TEXT]\n`); return 2; }
    const status = { accept: 'accepted', dismiss: 'dismissed', snooze: 'snoozed', reopen: 'open' }[sub];
    const id = Sg.setStatus(st, paths[1], status, { by: o.by && o.by !== true ? String(o.by) : null, untilS: sub === 'snooze' ? Sg.duration(o.for) : null, note: o.note && o.note !== true ? String(o.note) : null });
    Sg.saveState(stateFile, st); process.stdout.write(`${id}: ${status}\n`); return 0;
  }
  const watch = o.watch && o.watch !== true ? Number(o.watch) : 0, maxCycles = o['max-cycles'] ? Number(o['max-cycles']) : Infinity;
  let code = 0;
  for (let cycle = 1; ; cycle++) {
    const P = await prepare('suggest', paths, o); if (typeof P === 'number') return P;
    const goals = list(o.goals) || (P.model || P.gpu ? ['ttft', 'tpot', 'cost'] : ['ttft', 'cost']);
    const A = assess(P.r, { ...P.opts, goals });
    const sug = Sg.suggestions(P.r, A, { scope: o.scope && o.scope !== true ? String(o.scope) : 'all', minGain: o['min-gain'] ? Number(o['min-gain']) : undefined, inputs: o.demo ? '--demo' : paths.join(' '), requests: o.demo ? false : o.requests || null });
    const noState = !!o['no-state'], st = noState ? { version: 1, items: {}, feedback: [] } : Sg.loadState(stateFile), T = Sg.triage(sug, st);
    // a Slack, Lark or Langfuse sink that was a dry run or failed delivered nothing: the fresh ones stay new
    const sent = [];
    let undelivered = false;
    if (o.jsonl) { fs.appendFileSync(String(o.jsonl), T.fresh.map(x => JSON.stringify({ t: Math.floor(Date.now() / 1000), ...x })).join('\n') + (T.fresh.length ? '\n' : '')); }
    if (o.store) { const { DataStore } = await import('../../fleetops/src/store.mjs'); const recs = Sg.storeRecords(T); const w = new DataStore(String(o.store)).append('suggestion', recs, { source: 'aiinfra-suggest' }); sent.push(`${w.written ?? recs.length} records → fleetops store ${o.store}`); }
    const link = o.link && o.link !== true ? String(o.link) : null, live = !!o.live;
    for (const kind of ['slack', 'lark']) {
      const url = o[kind] && o[kind] !== true ? String(o[kind]) : o[kind] === true ? process.env[kind === 'slack' ? 'SLACK_WEBHOOK_URL' : 'LARK_WEBHOOK_URL'] : null;
      if (o[kind] && !url) { process.stderr.write(`--${kind}: give the webhook URL, or set ${kind === 'slack' ? 'SLACK_WEBHOOK_URL' : 'LARK_WEBHOOK_URL'}\n`); return 2; }
      if (url) { const res = await Sg.sendWebhook(kind, url, T.fresh, { live, link }); sent.push(res.dryRun ? `dry run: would send ${res.would} (add --live)` : `${res.sent} sent to ${kind}${res.error ? ` (failed: ${res.error})` : ''}`); if (res.error) code = 1; if (res.dryRun || res.error) undelivered = true; }
    }
    if (o.langfuse) {
      const res = await Sg.sendLangfuse(T.fresh, { host: process.env.LANGFUSE_HOST || process.env.LANGFUSE_BASE_URL, publicKey: process.env.LANGFUSE_PUBLIC_KEY, secretKey: process.env.LANGFUSE_SECRET_KEY, projectId: o['langfuse-project'] && o['langfuse-project'] !== true ? String(o['langfuse-project']) : null, live });
      sent.push(res.dryRun ? `dry run: would post ${res.would} (add --live)` : `${res.sent} Langfuse comments${res.errors && res.errors.length ? `; failed: ${res.errors.slice(0, 3).join(', ')}` : ''}${res.error ? `; ${res.error}` : ''}`);
      if (res.error || (res.errors && res.errors.length)) code = 1;
      if (res.dryRun || res.error || (res.errors && res.errors.length)) undelivered = true;
    }
    if (undelivered && T.fresh.length) { Sg.unraise(st, T); if (!noState) sent.push(`not marked as raised: the next run raises ${T.fresh.length === 1 ? 'it' : 'these'} again`); }
    if (!noState) Sg.saveState(stateFile, st);
    if (o.json) process.stdout.write(JSON.stringify({ kind: 'harness-ledger.suggest', cycle, state: noState ? null : stateFile, fresh: T.fresh, open: T.open, silenced: T.silenced.map(x => ({ id: x.id, change: x.change, status: x.status })), sinks: sent }, null, 1) + '\n');
    else process.stdout.write((watch ? `--- ${new Date().toISOString()}\n` : '') + Sg.suggestText(T, { all: !!o.all }) + (sent.length ? sent.map(x => `  ${x}`).join('\n') + '\n' : ''));
    if (!watch || cycle >= maxCycles) return code;
    await new Promise(res => setTimeout(res, watch * 1000));
  }
}

export async function main(argv) {
  const o = args(argv), [cmd, ...rawPaths] = o._, paths = rawPaths.map(expandHome);
  for (const k of ['requests', 'state', 'store', 'jsonl', 'out', 'outcomes', 'prices', 'engine', 'replicas', 'class-map', 'calibration', 'claude', 'codex', 'html', 'calls-out']) if (typeof o[k] === 'string') o[k] = expandHome(o[k]);
  if (!cmd || o.help || cmd === 'help') { process.stdout.write(HELP); return 0; }
  if (cmd === 'formats') { process.stdout.write(HELP.slice(HELP.indexOf('Inputs'), HELP.indexOf('Report options'))); return 0; }
  // a path that is not there (most often ~/.claude/projects on a machine without Claude Code): say so and what to try,
  // instead of the bare ENOENT a first run would otherwise end on
  // only where the arguments are input paths: suggest list|accept|… and lint's own arguments are not
  const takesPaths = ['assess', 'profile', 'doctor', 'advise', 'report', 'import', 'economics'].includes(cmd)
    || (cmd === 'suggest' && !['list', 'accept', 'dismiss', 'snooze', 'reopen', 'watch'].includes(paths[0]));
  const gone = o.demo || !takesPaths ? [] : paths.filter(p => !fs.existsSync(p));
  if (gone.length) {
    const agentLogs = gone.some(p => /\.(claude|codex)(\/|$)/.test(p));
    process.stderr.write(`harness-ledger: ${gone.map(p => `${p} does not exist`).join('; ')}.\n` +
      (agentLogs ? `  No ${gone.some(p => /\.codex/.test(p)) ? 'Codex' : 'Claude Code'} logs on this machine. Try it on sample data: aiinfra ${cmd} --demo\n` +
        '  Or point it at other traces: an OpenTelemetry GenAI or OpenInference export, a Langfuse export, or LiteLLM spend logs (harness-ledger formats).\n'
        : `  Give a file or folder that exists, or run aiinfra ${cmd} --demo for sample data.\n`));
    return 2;
  }
  if (cmd === 'demo') {
    const d = demoInputs(), calls = d.files.flatMap(f => importText(f.text, { file: f.name }));
    return report(calls, o, { engine: d.engine, replicas: d.replicas, outcomes: new Map(Object.entries(d.outcomes)) });
  }
  if (cmd === 'scan') {
    // scan reads only its own two folders: a path given to it would be dropped and the report be about ~/.claude/projects
    // instead, exit 0, so refuse it and name the commands that do take a path
    if (rawPaths.length) {
      process.stderr.write(`harness-ledger scan: takes no paths (got ${rawPaths.join(' ')}); it reads ~/.claude/projects and ~/.codex/sessions.\n` +
        '  For other logs: harness-ledger report PATH…, or scan --claude DIR / --codex DIR\n');
      return 2;
    }
    const home = os.homedir(), dirs = [o.claude || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'projects'), o.codex || path.join(process.env.CODEX_HOME || path.join(home, '.codex'), 'sessions')].filter(d => fs.existsSync(d));
    // a folder named with --claude or --codex that is not there is an error, as a missing path is for report: dropping
    // it would report on the other harness's logs alone, exit 0, as if the named folder had been read and was empty
    const unread = ['claude', 'codex'].filter(k => o[k] != null && (typeof o[k] !== 'string' || !fs.existsSync(o[k])));
    if (unread.length) {
      process.stderr.write(`harness-ledger scan: ${unread.map(k => typeof o[k] === 'string' && o[k] ? `--${k} ${o[k]} does not exist` : `--${k} needs a folder`).join('; ')}.\n` +
        '  Give a folder that exists, or leave the flag out to read the default (~/.claude/projects, ~/.codex/sessions).\n');
      return 2;
    }
    if (!dirs.length) { process.stderr.write('harness-ledger scan: no ~/.claude/projects or ~/.codex/sessions here; pass --claude DIR or --codex DIR, or use "report PATH"\n'); return 1; }
    const { calls, files, skipped } = await load(dirs, { ...o, since: o.since || '30d' });
    process.stderr.write(`scanned ${files} files in ${dirs.join(', ')}${skipped.length ? `; ${skipped.length} not recognised` : ''}\n`);
    return report(calls, o);
  }
  if (cmd === 'economics') {
    let calls, extra = {};
    if (o.demo) { const d = demoInputs(); calls = d.files.flatMap(f => importText(f.text, { file: f.name })); extra = { engine: d.engine, replicas: d.replicas, outcomes: new Map(Object.entries(d.outcomes)) }; }
    else { if (!paths.length) { process.stderr.write('harness-ledger economics: give files or folders (or --demo)\n'); return 2; } ({ calls } = await load(paths, o)); }
    if (!calls.length) { process.stderr.write('harness-ledger: no model calls found in the input\n'); return 1; }
    const opts = { prices: o.prices === 'relative' ? 'relative' : o.prices ? readJson(o.prices) : DEFAULT_PRICES, outcomes: extra.outcomes || loadOutcomes(o.outcomes ? read(o.outcomes) : null),
      engineSpans: extra.engine || (o.engine ? read(o.engine) : null), replicas: extra.replicas || (o.replicas ? readJson(o.replicas) : null), gpuPrices: o['gpu-prices'] ? readJson(o['gpu-prices']) : {} };
    if (o['cache-ttl']) opts.cacheTtlS = Number(o['cache-ttl']);
    const r = ledger(calls, opts), n = k => (o[k] != null && o[k] !== true ? Number(o[k]) : undefined);
    let selfHostPrice = o['self-host-price'] ? readJson(o['self-host-price']) : null;
    const ocPick = { model: o['opencost-model'] || null, namespace: o['opencost-namespace'] || null };
    if (o.opencost) {
      const src = String(o.opencost);
      let j;
      if (/^https?:\/\//.test(src)) {
        // the window is one query value: an RFC 3339 offset's "+" would read as a space, an "&" would start a parameter
        const r = await fetch(`${src.replace(/\/$/, '')}/inferenceCost/total?window=${encodeURIComponent(o['opencost-window'] || '7d')}&aggregate=model_name,namespace&costBasis=allocation`);
        if (!r.ok) throw new Error(`opencost: HTTP ${r.status}${r.statusText ? ` ${r.statusText}` : ''} from /inferenceCost/total`);
        j = await r.json();
      } else j = readJson(src);
      selfHostPrice = toSelfHostPrice(opencostRest(j, ocPick));
    } else if (o['opencost-prom']) selfHostPrice = toSelfHostPrice(await opencostProm(String(o['opencost-prom']), { ...ocPick, window: o['opencost-window'] || '24h' }));
    const E = economics(r.calls, r.report, { model: o['self-host-model'] || undefined, gpu: o.gpu || undefined, ttft: n('ttft'), tpot: n('tpot'), gpuRate: n('gpu-rate'),
      selfSuccessRate: n('self-host-success-rate'), apiSuccessRate: n('api-success-rate'), tokenScale: n('token-scale'), days: n('days'), tasksPerDay: n('tasks-per-day'), unitPrice: n('unit-price'),
      selfHostPrice, cacheTtlS: opts.cacheTtlS, spare: !o['no-spare'], calibration: o.calibration ? readJson(o.calibration) : null, kvOffload: !!o['kv-offload'], cpuKvGB: n('cpu-kv-gb'), pcieGBs: n('pcie-gbs') });
    process.stdout.write(o.json ? JSON.stringify(E, null, 1) + '\n' : economicsText(E));
    return 0;
  }
  if (['assess', 'profile', 'doctor', 'advise'].includes(cmd)) return optimizeCmd(cmd, paths, o);
  if (cmd === 'suggest') return suggestCmd(paths, o);
  if (cmd === 'lint') {
    if (!paths.length) { process.stderr.write('harness-ledger lint PATH… [--static-after 1024] [--md|--json] [--fail]\n'); return 2; }
    const files = []; const walkAll = p => { const st = fs.statSync(p); if (st.isDirectory()) { for (const e of fs.readdirSync(p)) if (!e.startsWith('.') && e !== 'node_modules') walkAll(path.join(p, e)); } else if (LINT_EXT.test(p) || paths.includes(p)) files.push(p); };
    for (const p of paths) walkAll(p);
    const R = lintReport(files.flatMap(f => lintFile(f, read(f), { staticAfter: o['static-after'] ? Number(o['static-after']) : undefined })));
    process.stdout.write(o.json ? JSON.stringify(R, null, 1) + '\n' : o.md ? lintMarkdown(R) : lintText(R));
    return o.fail && R.issues ? 3 : 0;
  }
  if (cmd === 'mooncake') {
    if (o.requests) {
      const rows = toMooncake(parseRequests(read(o.requests)), { block: o['block-size'] ? Number(o['block-size']) : undefined, salt: o.salt && o.salt !== true ? String(o.salt) : undefined });
      const body = rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
      if (o.out) { fs.writeFileSync(o.out, body); process.stderr.write(`${rows.length} requests → ${o.out} (Mooncake format, no text)\n`); } else process.stdout.write(body);
      return 0;
    }
    if (!paths.length) { process.stderr.write('harness-ledger mooncake TRACE.jsonl [--sim-replicas 8 --cache-tokens 4000000] | --requests FILE --out trace.jsonl\n'); return 2; }
    const rs = paths.flatMap(p => walk(p)).flatMap(f => mooncakeRows(read(f)));
    if (!rs.length) { process.stderr.write('no Mooncake rows (hash_ids, input_length) in the input\n'); return 1; }
    const curve = reuseCurve(rs), R = o['sim-replicas'] ? routing(rs, { replicas: Number(o['sim-replicas']), cacheTokensPerReplica: o['cache-tokens'] ? Number(o['cache-tokens']) : 4e6 }) : null;
    const res = { kind: 'harness-ledger.mooncake', requests: rs.length, inputTokens: rs.reduce((a, r) => a + r.input_length, 0), curve, routing: R };
    if (o.json) { process.stdout.write(JSON.stringify(res, null, 1) + '\n'); return 0; }
    const tok = v => (!Number.isFinite(v) ? 'unbounded' : v >= 1e6 ? `${v / 1e6}M` : `${v / 1e3}K`);
    process.stdout.write(`${rs.length} requests, ${(res.inputTokens / 1e6).toFixed(1)}M input tokens\n\nprefix-cache hit rate by cache size (tokens):\n` + curve.map(c => `  ${tok(c.cacheTokens).padStart(9)}  ${(100 * c.hitRate).toFixed(1)}%`).join('\n') + '\n' +
      (R ? `\n${R.replicas} replicas × ${tok(R.cacheTokensPerReplica)} tokens: random routing ${(100 * R.random).toFixed(1)}%, prefix-aware routing ${(100 * R.prefix).toFixed(1)}% (ceiling ${(100 * R.ceiling).toFixed(1)}%)\n` : ''));
    return 0;
  }
  if (cmd === 'outcomes') {
    if (!paths.length) { process.stderr.write('harness-ledger outcomes: give per_instance_details.json files, folders of them, or task JSON/CSV\n'); return 2; }
    const tasks = [];
    for (const f of paths.flatMap(p => walk(p)).concat(paths.flatMap(p => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter(x => x.endsWith('.csv')).map(x => path.join(p, x)) : p.endsWith('.csv') ? [p] : [])))) {
      const run = path.basename(f).replace(/\.(json|csv)(\.gz)?$/, '').replace(/^per_instance_details$/, path.basename(path.dirname(f)));
      if (f.endsWith('.csv')) { tasks.push(...tasksFromCsv(read(f), { run })); continue; }
      const j = readJson(f);
      if (Array.isArray(j)) { tasks.push(...tasksFromRows(j, { run })); continue; }
      // a sibling metadata.yaml (SWE-bench experiments layout) names the model
      const meta = [f.replace(/\.json$/, '.yaml'), path.join(path.dirname(f), 'metadata.yaml')].find(x => fs.existsSync(x));
      const name = meta && (read(meta).match(/^\s*name:\s*(.+)$/m) || [])[1];
      tasks.push(...tasksFromSwebench(j, { run, model: name ? name.trim() : null }));
    }
    const R = outcomeReport(tasks);
    process.stdout.write(o.json ? JSON.stringify(R, null, 1) + '\n' : outcomeText(R));
    return R.runs.length ? 0 : 1;
  }
  if (cmd === 'import' || cmd === 'report') {
    if (!paths.length) { process.stderr.write(`harness-ledger ${cmd}: give files or folders\n`); return 2; }
    if (o.format && !IMPORTERS[o.format]) { process.stderr.write(`--format: one of ${Object.keys(IMPORTERS).join(', ')}\n`); return 2; }
    const { calls, files, skipped } = await load(paths, o);
    if (skipped.length) process.stderr.write(`not recognised (pass --format): ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}\n`);
    if (cmd === 'report') return report(calls, o);
    const body = calls.map(c => JSON.stringify(c)).join('\n') + (calls.length ? '\n' : '');
    if (o.out) { fs.writeFileSync(o.out, body); process.stderr.write(`${calls.length} calls from ${files} files → ${o.out}\n`); } else process.stdout.write(body);
    return 0;
  }
  process.stderr.write(`harness-ledger: unknown command "${cmd}"\n\n${HELP}`); return 2;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { process.stderr.write(`harness-ledger: ${e.message}\n`); process.exitCode = 1; });
}
