#!/usr/bin/env node
// Every tool, end to end, on public traces and logs: does the infrastructure tooling work on real data, not just on
// fixtures? It downloads each public dataset once (GitHub-hosted, so it runs in CI), runs the tools a user would run
// on it, checks the outcome against what the data is known to contain, and writes a report.
//
//   node validation/public/validate.mjs [--data DIR] [--out DIR] [--only demo,azure,…] [--full] [--json]
//
//   --data   where downloads are cached (default: public-data); --out where stores and reports go (default: validation-out)
//   --full   also the large ones (Philly's full trace, ~1 GB)
// Exit code 1 when any step fails; a dataset that can't be downloaded is skipped, and says so.
// Licenses: Azure LLM traces, Philly and AcmeTrace CC BY 4.0; BurstGPT CC BY 4.0; Mooncake traces Apache-2.0;
// MLPerf results are MLCommons publications (derived numbers are unverified by MLCommons).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const AIINFRA = path.join(ROOT, 'bin', 'aiinfra.mjs'), FLEETOPS = path.join(ROOT, 'fleetops', 'tools', 'fleetops.mjs');
const args = process.argv.slice(2), opt = k => { const i = args.indexOf(`--${k}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined; };
const DATA = path.resolve(opt('data') || 'public-data'), OUT = path.resolve(opt('out') || 'validation-out'), FULL = args.includes('--full'), JSON_OUT = args.includes('--json');
const ONLY = opt('only') ? new Set(opt('only').split(',')) : null;
const RAW = 'https://raw.githubusercontent.com', MLP = `${RAW}/mlcommons/inference_results_v5.0/main`;

export const DATASETS = {
  azure: { what: 'Azure LLM inference traces 2023 (code and conversation, one hour each)', files: { 'AzureLLMInferenceTrace_code.csv': `${RAW}/Azure/AzurePublicDataset/master/data/AzureLLMInferenceTrace_code.csv`, 'AzureLLMInferenceTrace_conv.csv': `${RAW}/Azure/AzurePublicDataset/master/data/AzureLLMInferenceTrace_conv.csv` } },
  burstgpt: { what: 'BurstGPT: ChatGPT and GPT-4 requests from an Azure OpenAI deployment (first 1.4M)', files: { 'BurstGPT_1.csv': `${RAW}/HPMLL/BurstGPT/main/data/BurstGPT_1.csv` } },
  mooncake: { what: 'Mooncake (Kimi) traces with prefix-block hashes: conversation and tool-agent', files: { 'conversation_trace.jsonl': `${RAW}/kvcache-ai/Mooncake/main/FAST25-release/traces/conversation_trace.jsonl`, 'toolagent_trace.jsonl': `${RAW}/kvcache-ai/Mooncake/main/FAST25-release/traces/toolagent_trace.jsonl` } },
  rcaeval: { what: 'RCAEval RE2-OB: 90 faults injected into Online Boutique services, each with its root-cause service (metrics, through rcaeval_cases.py)', files: {} },
  acme: { what: 'AcmeTrace Kalos: 3 months of LLM-development jobs on a 1,416-GPU A100 cluster', files: { 'trace_kalos.csv': `${RAW}/InternLM/AcmeTrace/main/data/job_trace/trace_kalos.csv` } },
  mlperf: { what: 'MLPerf Inference v5.0 Llama 2 70B Server results (H100, H200, B200, MI325X)', files: Object.fromEntries(['closed/NVIDIA/results/DGX-H100_H100-SXM-80GBx8_TRT', 'closed/NVIDIA/results/H200-SXM-141GBx8_TRT', 'closed/NVIDIA/results/B200-SXM-180GBx8_TRT', 'closed/AMD/results/8xMI325X_2xEPYC_9575F']
    .map(s => [`mlperf/${s}/llama2-70b-99/Server/performance/run_1/mlperf_log_summary.txt`, `${MLP}/${s}/llama2-70b-99/Server/performance/run_1/mlperf_log_summary.txt`])) },
  philly: { what: 'Microsoft Philly: the full 2017 trace (jobs, machines, GPU utilization)', full: true, files: { 'philly-trace.tar.gz': 'https://media.githubusercontent.com/media/msr-fiddle/philly-traces/master/trace-data.tar.gz' } },
};

function fetchAll(name) {
  const d = DATASETS[name], missing = [];
  for (const [rel, url] of Object.entries(d.files)) {
    const f = path.join(DATA, rel);
    if (fs.existsSync(f) && fs.statSync(f).size > 0) continue;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const r = spawnSync('curl', ['-fsSL', '--retry', '2', '--max-time', '600', '-o', `${f}.part`, url], { encoding: 'utf8' });
    if (r.status !== 0) { fs.rmSync(`${f}.part`, { force: true }); missing.push(`${rel}: ${(r.stderr || r.error?.message || `curl exit ${r.status}`).trim().split('\n').pop()}`); continue; }
    fs.renameSync(`${f}.part`, f);
  }
  return missing;
}

// one command: argv after the script, its JSON (when --json), and how long it took
function run(script, argv, { json = true, cwd = OUT, timeoutMs = 600000 } = {}) {
  const t0 = Date.now(), r = spawnSync(process.execPath, [script, ...argv, ...(json ? ['--json'] : [])], { encoding: 'utf8', cwd, maxBuffer: 1 << 28, timeout: timeoutMs, env: { ...process.env, NO_COLOR: '1' } });
  let out = null;
  if (json) { try { out = JSON.parse(r.stdout); } catch { out = null; } }
  const shown = `${script === AIINFRA ? 'aiinfra' : script === FLEETOPS ? 'fleetops' : path.basename(script)} ${argv.join(' ')}`.replaceAll(DATA, '$DATA').replaceAll(OUT, '$OUT');
  if (r.status !== 0) throw Object.assign(new Error(`${shown} exited ${r.status ?? r.signal}: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ')}`), { command: shown });
  return { out, text: r.stdout, err: r.stderr, s: (Date.now() - t0) / 1000, command: shown };
}
const D = rel => path.join(DATA, rel), O = rel => path.join(OUT, rel);
const expect = (cond, what) => { if (!cond) throw new Error(`expected ${what}`); };

// Each step: the datasets it needs, what it runs, and what the data is known to contain
export const STEPS = [
  { id: 'demo', needs: [], title: 'The whole loop on a real week of the Philly GPU cluster (ships with the repo)', go() {
    const r = run(AIINFRA, ['demo', '--out', O('demo')]);
    const j = r.out;
    expect(j.observe.gpuHours > 300000, `about 315,000 GPU-hours in the week (got ${Math.round(j.observe.gpuHours)})`);
    expect(j.diagnose.length >= 5, `at least 5 failure incidents (got ${j.diagnose.length})`);
    expect(j.diagnose.some(d => d.kind === 'workload'), 'a workload cause among them (one namespace owns the failures)');
    expect(j.plan && j.plan.weekly > 1000, 'a plan worth over 1,000 GPU-hours a week');
    return { metrics: { gpuHours: Math.round(j.observe.gpuHours), goodput: +j.observe.goodput.toFixed(3), incidents: j.diagnose.length, planGpuHoursPerWeek: Math.round(j.plan.weekly) }, commands: [r.command] };
  } },
  { id: 'azure', needs: ['azure'], title: 'Azure LLM traces: import, convert, replay on a simulated fleet', go() {
    const S = O('stores/azure'), cmds = [];
    for (const [f, pool] of [['AzureLLMInferenceTrace_code.csv', 'azure-code'], ['AzureLLMInferenceTrace_conv.csv', 'azure-conv']]) cmds.push(run(FLEETOPS, ['data', 'import', 'azure-llm', D(f), '--store', S, '--pool', pool]).command);
    const sum = run(FLEETOPS, ['data', 'summary', '--store', S]).out.summary;
    expect(sum.request?.records > 20000, `over 20,000 requests imported (got ${sum.request?.records})`);
    const conv = run(AIINFRA, ['convert-trace', D('AzureLLMInferenceTrace_conv.csv'), '-o', O('azure-conv.csv'), '--minutes', '10'], { json: false });
    cmds.push(conv.command);
    const fs1 = run(AIINFRA, ['fleetscope', 'run', '--template', 'burst', '--trace', O('azure-conv.csv')]);
    cmds.push(fs1.command);
    const asDrawn = fs1.out.fleet[0];
    expect(fs1.out.trace.requests > 2000, `a 10-minute window of over 2,000 requests (got ${fs1.out.trace.requests})`);
    expect(Number.isFinite(asDrawn.ttftP99) && Number.isFinite(asDrawn.tpotP99), 'finite TTFT and TPOT p99 from the replay');
    return { metrics: { requests: sum.request.records, replayed: fs1.out.trace.requests, slo: asDrawn.slo, ttftP99s: +asDrawn.ttftP99.toFixed(3), tpotP99s: +asDrawn.tpotP99.toFixed(4) }, commands: cmds };
  } },
  { id: 'burstgpt', needs: ['burstgpt'], title: 'BurstGPT: convert a busy half hour and replay it', go() {
    // the trace is sparse at first; this window (from second 4,449,900) is one of its busiest
    const c = run(AIINFRA, ['convert-trace', D('BurstGPT_1.csv'), '-o', O('burst.csv'), '--start-offset', '4449900', '--minutes', '30'], { json: false });
    const rows = fs.readFileSync(O('burst.csv'), 'utf8').trim().split('\n').length - 1;
    expect(rows > 1000, `over 1,000 requests in the busy half hour (got ${rows})`);
    const r = run(AIINFRA, ['fleetscope', 'run', '--template', 'burst', '--trace', O('burst.csv')]);
    expect(Number.isFinite(r.out.fleet[0].ttftP99), 'a finite TTFT p99 from the replay');
    return { metrics: { requests: rows, slo: +r.out.fleet[0].slo.toFixed(4), ttftP99s: +r.out.fleet[0].ttftP99.toFixed(3), peakGpus: r.out.fleet[0].peakGpus }, commands: [c.command, r.command] };
  } },
  { id: 'mooncake', needs: ['mooncake'], title: 'Mooncake traces: agentic profile, prefix reuse and KV tiers', go() {
    const st = run(AIINFRA, ['agentic', 'stats', D('toolagent_trace.jsonl')]);
    expect(st.out.requests > 20000, `over 20,000 tool-agent requests (got ${st.out.requests})`);
    expect(st.out.cacheHit > 0.3 && st.out.cacheHit < 0.95, `a prefix cache hit rate between 30% and 95% (got ${st.out.cacheHit})`);
    const kv = run(AIINFRA, ['inference', 'kv-tiers', '--trace', D('conversation_trace.jsonl'), '--model', 'llama33-70b', '--gpu', 'H100', '--tp', '4']);
    expect(kv.out.inputs.requests > 10000, `over 10,000 conversation requests (got ${kv.out.inputs.requests})`);
    return { metrics: { toolagentRequests: st.out.requests, cacheHit: +st.out.cacheHit.toFixed(3), islP50: st.out.isl.p50, kvRequests: kv.out.inputs.requests, gpuKvGB: kv.out.tiersGB?.gpu }, commands: [st.command, kv.command] };
  } },
  { id: 'rcaeval', needs: ['rcaeval'], title: 'RCAEval RE2-OB: find each injected fault and name its service', go() {
    // the cases' metrics from Hugging Face as CSV (Python and DuckDB; not -I, which hides pip's user site-packages)
    const x = spawnSync('python3', [path.join(ROOT, 'validation', 'public', 'rcaeval_cases.py'), O('rcaeval'), '--dataset', 'RE2-OB'], { encoding: 'utf8', maxBuffer: 1 << 26, cwd: OUT, timeout: 1800000 });
    if (x.status === 3 || x.error) return { skipped: `rcaeval_cases.py: ${(x.stderr || x.error?.message || '').trim().split('\n').pop() || 'needs Python and DuckDB'}` };
    if (x.status !== 0) throw new Error(`rcaeval_cases.py exited ${x.status}: ${(x.stderr || '').trim().split('\n').pop()}`);
    const got = JSON.parse(x.stdout), S = O('stores/rcaeval'), labels = O('rcaeval-labels.jsonl'), cmds = ['python3 validation/public/rcaeval_cases.py $OUT/rcaeval --dataset RE2-OB'];
    fs.rmSync(S, { recursive: true, force: true }); fs.rmSync(labels, { force: true });
    for (let i = 0; i < got.cases.length; i += 30) run(FLEETOPS, ['data', 'import', 'rcaeval', ...got.cases.slice(i, i + 30), '--store', S, '--labels-out', labels]);
    cmds.push('fleetops data import rcaeval $OUT/rcaeval/cases/* --store $OUT/stores/rcaeval --labels-out $OUT/rcaeval-labels.jsonl');
    expect(got.cases.length >= 85, `about 90 RE2-OB cases (got ${got.cases.length}; missing: ${got.missing.slice(0, 3).join('; ')})`);
    // localization: given the injection time, is the root-cause service ranked first, in the top 3?
    const ev = run(FLEETOPS, ['rca', 'eval', '--labels', labels, '--store', S]);
    cmds.push(ev.command);
    const e = ev.out.evaluation;
    expect(e.top1 >= 0.8, `the root-cause service first in at least 80% of cases (got ${(e.top1 * 100).toFixed(0)}%)`);
    expect(e.top3 >= 0.92, `in the top 3 in at least 92% (got ${(e.top3 * 100).toFixed(0)}%)`);
    // detection: the change point found without being told (within a minute before to 10 after the injection), and
    // no change found in the normal period before it
    let found = 0, early = 0, falseAlarm = 0;
    const L = fs.readFileSync(labels, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    for (const l of L) {
      const w = run(FLEETOPS, ['rca', 'localize', '--from', String(l.incident.start), '--to', String(l.incident.to), '--store', S]).out.localize;
      if (w.found && w.at >= l.incident.from - 60 && w.at <= l.incident.from + 600) found++; else if (w.found && w.at < l.incident.from - 60) early++;
      if (run(FLEETOPS, ['rca', 'localize', '--from', String(l.incident.start), '--to', String(l.incident.from - 1), '--store', S]).out.localize.found) falseAlarm++;
    }
    cmds.push('fleetops rca localize --from START --to END --store $OUT/stores/rcaeval --json   # each case, and its normal period alone');
    expect(found / L.length >= 0.85, `the fault's change point found in at least 85% of cases (got ${found}/${L.length})`);
    expect(falseAlarm / L.length <= 0.1, `a change "found" in at most 10% of the normal periods (got ${falseAlarm}/${L.length})`);
    return { metrics: { cases: L.length, top1: +e.top1.toFixed(3), top3: +e.top3.toFixed(3), detected: +(found / L.length).toFixed(3), earlyAlarms: early, falseAlarms: +(falseAlarm / L.length).toFixed(3) }, commands: cmds };
  } },
  { id: 'acme', needs: ['acme'], title: 'AcmeTrace Kalos: job outcomes, failure incidents, no node named from a count', go() {
    const S = O('stores/acme'), cmds = [];
    cmds.push(run(FLEETOPS, ['data', 'import', 'acme', D('trace_kalos.csv'), '--store', S, '--cluster', 'kalos']).command);
    const sum = run(FLEETOPS, ['data', 'summary', '--store', S]).out.summary;
    expect(sum.job?.records > 50000, `over 50,000 jobs (got ${sum.job?.records})`);
    const det = run(FLEETOPS, ['rca', 'detect', '--store', S, '--diagnose']);
    cmds.push(det.command);
    const incs = det.out.incidents || det.out.detected || [];
    expect(incs.length > 0, 'failure incidents detected in three months of jobs');
    const blamed = JSON.stringify(det.out).match(/fault on (\d+)\b/);
    expect(!blamed, `no node named from a node count (found "fault on ${blamed?.[1]}")`);
    return { metrics: { jobs: sum.job.records, incidents: incs.length }, commands: cmds };
  } },
  { id: 'mlperf', needs: ['mlperf'], title: 'MLPerf v5.0: calibrate the Inference Sizer against published results', go() {
    const S = O('stores/mlperf'), cmds = [];
    for (const rel of Object.keys(DATASETS.mlperf.files)) cmds.push(run(FLEETOPS, ['data', 'import', 'mlperf', D(rel), '--store', S, '--path', rel.replace(/^mlperf\//, ''), '--t', '1743552000']).command);
    const cal = run(FLEETOPS, ['calibrate', 'benchmarks', '--store', S, '--profile', O('mlperf-profile.json')], { json: false });
    cmds.push(cal.command);
    const h100 = cal.text.match(/DGX-H100_H100-SXM-80GBx8_TRT: used 8; spec-sheet model (\d+)[^→]*→ calibrated (\d+)/);
    expect(h100, 'an H100 line in the calibration');
    expect(+h100[2] === 8, `the calibrated sizer to match the 8 GPUs MLPerf used on H100 (got ${h100[2]})`);
    return { metrics: { h100SpecSheet: +h100[1], h100Calibrated: +h100[2], profile: fs.existsSync(O('mlperf-profile.json')) }, commands: cmds };
  } },
  { id: 'logs', needs: [], title: 'One log view on real-format kernel, Kubernetes and NVSentinel files (ship with the repo)', go() {
    const sig = path.join(ROOT, 'fleetops', 'tests', 'fixtures', 'signals'), dir = O('logs-files');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(sig, 'nvidia_smi_q.txt'), path.join(dir, 'gpu-a01.nvidia-smi-q.txt'));
    for (const f of ['kernel.log', 'k8s_events.json']) fs.copyFileSync(path.join(sig, f), path.join(dir, f));
    fs.copyFileSync(path.join(ROOT, 'fleetops', 'tests', 'fixtures', 'nvsentinel-events.jsonl'), path.join(dir, 'nvsentinel.jsonl'));
    const help = spawnSync(process.execPath, [FLEETOPS, 'help'], { encoding: 'utf8' }).stdout;
    if (!/fleetops logs/.test(help)) return { skipped: 'this version has no `fleetops logs`' };
    const r = run(FLEETOPS, ['logs', '--files', ...fs.readdirSync(dir).map(f => path.join(dir, f))], { cwd: dir });
    const ev = r.out.logs.events, xid = ev.find(e => e.code === 'xid48' && e.source === 'kernel');
    expect(xid && xid.gpu === '1' && /^GPU-/.test(xid.uuid || ''), 'the kernel XID 48 resolved from its PCI address to GPU 1 and its UUID');
    expect(new Set(ev.map(e => e.source)).size >= 3, 'events from at least three sources in one view');
    return { metrics: { events: ev.length, sources: [...new Set(ev.map(e => e.source))].length, hard: ev.filter(e => e.severity === 'hard').length }, commands: [r.command] };
  } },
  { id: 'philly-full', needs: ['philly'], full: true, title: 'Philly, the full trace: import a week from the original archive', go() {
    const dir = O('philly'); fs.mkdirSync(dir, { recursive: true });
    const x = spawnSync('tar', ['xzf', D('philly-trace.tar.gz'), '-C', dir, 'trace-data/cluster_job_log', 'trace-data/cluster_machine_list'], { encoding: 'utf8' });
    if (x.status !== 0) throw new Error(`tar: ${x.stderr}`);
    const S = O('stores/philly'), cmds = [];
    cmds.push(run(FLEETOPS, ['data', 'import', 'philly-machines', path.join(dir, 'trace-data/cluster_machine_list'), '--store', S, '--from', '2017-11-08']).command);
    cmds.push(run(FLEETOPS, ['data', 'import', 'philly-jobs', path.join(dir, 'trace-data/cluster_job_log'), '--store', S, '--from', '2017-11-08', '--to', '2017-11-15']).command);
    const sum = run(FLEETOPS, ['data', 'summary', '--store', S]).out.summary;
    expect(sum.placement?.records > 10000, `over 10,000 placements in the week (got ${sum.placement?.records})`);
    return { metrics: { placements: sum.placement.records, jobs: sum.job?.records }, commands: cmds };
  } },
];

export function main() {
  fs.mkdirSync(OUT, { recursive: true }); fs.mkdirSync(DATA, { recursive: true });
  const results = [];
  for (const s of STEPS) {
    if (ONLY && !ONLY.has(s.id)) continue;
    if (s.full && !FULL) { results.push({ id: s.id, title: s.title, status: 'skipped', why: 'large: run with --full' }); continue; }
    const t0 = Date.now();
    const missing = s.needs.flatMap(fetchAll);
    if (missing.length) { results.push({ id: s.id, title: s.title, status: 'skipped', why: `download failed: ${missing.join('; ')}` }); continue; }
    try {
      const r = s.go();
      results.push(r.skipped ? { id: s.id, title: s.title, status: 'skipped', why: r.skipped } : { id: s.id, title: s.title, status: 'pass', seconds: +((Date.now() - t0) / 1000).toFixed(1), ...r });
    } catch (e) { results.push({ id: s.id, title: s.title, status: 'fail', seconds: +((Date.now() - t0) / 1000).toFixed(1), error: e.message, ...(e.command ? { command: e.command } : {}) }); }
    if (!JSON_OUT) { const r = results.at(-1); console.error(`${r.status.toUpperCase().padEnd(7)} ${r.id.padEnd(12)} ${r.error || r.why || Object.entries(r.metrics || {}).map(([k, v]) => `${k} ${v}`).join(', ')}`); }
  }
  const report = { at: new Date().toISOString(), node: process.version, datasets: Object.fromEntries(Object.entries(DATASETS).map(([k, d]) => [k, d.what])), results,
    totals: results.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {}) };
  fs.writeFileSync(O('report.json'), JSON.stringify(report, null, 1));
  fs.writeFileSync(O('report.md'), markdown(report));
  if (JSON_OUT) console.log(JSON.stringify(report, null, 1)); else console.error(`\n${Object.entries(report.totals).map(([k, v]) => `${v} ${k}`).join(', ')}; report: ${O('report.md')}`);
  return results.some(r => r.status === 'fail') ? 1 : 0;
}

export function markdown(r) {
  const L = [`# Public data validation, ${r.at.slice(0, 10)}`, '', `Node ${r.node}. ${Object.entries(r.totals).map(([k, v]) => `${v} ${k}`).join(', ')}.`, '', '| Step | Data | Result | Numbers | Seconds |', '|---|---|---|---|---:|'];
  for (const x of r.results) L.push(`| ${x.id} | ${x.title} | ${x.status === 'pass' ? 'pass' : x.status === 'fail' ? `**fail**: ${String(x.error).replace(/\|/g, '/')}` : `skipped: ${x.why}`} | ${Object.entries(x.metrics || {}).map(([k, v]) => `${k} ${v}`).join(', ')} | ${x.seconds ?? ''} |`);
  L.push('', '## Commands', '');
  for (const x of r.results.filter(y => y.commands)) { L.push(`**${x.id}**`, '', '```bash', ...x.commands, '```', ''); }
  return L.join('\n') + '\n';
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
