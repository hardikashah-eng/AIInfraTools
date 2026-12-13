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
// MLPerf results are MLCommons publications (derived numbers are unverified by MLCommons); the FreeInference agent trace
// and its cache replay CC BY 4.0 (Nixon et al., arXiv:2612.11778).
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
const FI_HF = 'https://huggingface.co/datasets/harvardMadsys/freeinference_agentic_trace/resolve/main';

// DuckDB for the steps whose data is Parquet (the tools themselves read JSON lines and CSV). Python runs isolated (-I),
// so it sees DuckDB from the system's packages or from $DATA/pydeps; in GitHub Actions it is installed there once.
function duckdbPython() {
  const pydeps = path.join(DATA, 'pydeps');
  const has = extra => spawnSync('python3', ['-I', '-c', `import sys; sys.path[:0] = ${JSON.stringify(extra)}; import duckdb`], { encoding: 'utf8' }).status === 0;
  if (has([])) return { ok: true, pydeps: null };
  if (has([pydeps])) return { ok: true, pydeps };
  if (process.env.GITHUB_ACTIONS) {
    const r = spawnSync('python3', ['-m', 'pip', 'install', '--quiet', '--target', pydeps, 'duckdb'], { encoding: 'utf8' });
    if (r.status === 0 && has([pydeps])) return { ok: true, pydeps };
  }
  return { ok: false, why: `needs Python 3 with DuckDB (pip install duckdb, or pip install --target ${pydeps} duckdb)` };
}

export const DATASETS = {
  // the week itself is on Hugging Face: the step fetches it (fetchOne), so only the release's replay is listed here
  freeinference: { what: 'FreeInference agent trace, one week (2026-06-07): 6,859 agent requests with 16-token prefix blocks, and the release\'s own cache replay', files: {
    'freeinference/2026-06-07_2026-06-13/tallies.parquet': `${RAW}/HarvardMadSys/freeinference_agentic_trace/main/data/v1/simulation/2026-06-07_2026-06-13/tallies.parquet` } },
  azure: { what: 'Azure LLM inference traces 2023 (code and conversation, one hour each)', files: { 'AzureLLMInferenceTrace_code.csv': `${RAW}/Azure/AzurePublicDataset/master/data/AzureLLMInferenceTrace_code.csv`, 'AzureLLMInferenceTrace_conv.csv': `${RAW}/Azure/AzurePublicDataset/master/data/AzureLLMInferenceTrace_conv.csv` } },
  burstgpt: { what: 'BurstGPT: ChatGPT and GPT-4 requests from an Azure OpenAI deployment (first 1.4M)', files: { 'BurstGPT_1.csv': `${RAW}/HPMLL/BurstGPT/main/data/BurstGPT_1.csv` } },
  mooncake: { what: 'Mooncake (Kimi) traces with prefix-block hashes: conversation and tool-agent', files: { 'conversation_trace.jsonl': `${RAW}/kvcache-ai/Mooncake/main/FAST25-release/traces/conversation_trace.jsonl`, 'toolagent_trace.jsonl': `${RAW}/kvcache-ai/Mooncake/main/FAST25-release/traces/toolagent_trace.jsonl` } },
  acme: { what: 'AcmeTrace Kalos: 3 months of LLM-development jobs on a 1,416-GPU A100 cluster', files: { 'trace_kalos.csv': `${RAW}/InternLM/AcmeTrace/main/data/job_trace/trace_kalos.csv` } },
  mlperf: { what: 'MLPerf Inference v5.0 Llama 2 70B Server results (H100, H200, B200, MI325X)', files: Object.fromEntries(['closed/NVIDIA/results/DGX-H100_H100-SXM-80GBx8_TRT', 'closed/NVIDIA/results/H200-SXM-141GBx8_TRT', 'closed/NVIDIA/results/B200-SXM-180GBx8_TRT', 'closed/AMD/results/8xMI325X_2xEPYC_9575F']
    .map(s => [`mlperf/${s}/llama2-70b-99/Server/performance/run_1/mlperf_log_summary.txt`, `${MLP}/${s}/llama2-70b-99/Server/performance/run_1/mlperf_log_summary.txt`])) },
  philly: { what: 'Microsoft Philly: the full 2017 trace (jobs, machines, GPU utilization)', full: true, files: { 'philly-trace.tar.gz': 'https://media.githubusercontent.com/media/msr-fiddle/philly-traces/master/trace-data.tar.gz' } },
};

// one download into $DATA (kept for the next run); the reason it failed, or null
function fetchOne(rel, url) {
  const f = path.join(DATA, rel);
  if (fs.existsSync(f) && fs.statSync(f).size > 0) return null;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const r = spawnSync('curl', ['-fsSL', '--retry', '2', '--max-time', '600', '-o', `${f}.part`, url], { encoding: 'utf8' });
  if (r.status !== 0) { fs.rmSync(`${f}.part`, { force: true }); return `${rel}: ${(r.stderr || r.error?.message || `curl exit ${r.status}`).trim().split('\n').pop()}`; }
  fs.renameSync(`${f}.part`, f);
  return null;
}

function fetchAll(name) {
  return Object.entries(DATASETS[name].files).map(([rel, url]) => fetchOne(rel, url)).filter(Boolean);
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
  { id: 'freeinference', needs: ['freeinference'], title: 'FreeInference agent trace: KV reuse by cache lifetime against the release\'s replay, the agent profile against the trace', go() {
    const week = 'freeinference/2026-06-07_2026-06-13';
    const missing = ['requests', 'sessions'].map(t => fetchOne(`${week}/${t}.parquet`, `${FI_HF}/release/2026-06-07_2026-06-13/processed/${t}.parquet`)).filter(Boolean);
    if (missing.length) return { skipped: `download failed: ${missing.join('; ')}` };
    const py = duckdbPython();
    if (!py.ok) return { skipped: py.why };
    const wk = D(week), trace = O('freeinference-week.jsonl'), ref = O('freeinference-reference.json');
    const conv = spawnSync('python3', ['-I', path.join(ROOT, 'validation', 'public', 'freeinference_week.py'), '--week', wk, '--out', trace, '--group', '16', '--reference', ref, '--tallies', path.join(wk, 'tallies.parquet'), ...(py.pydeps ? ['--pydeps', py.pydeps] : [])], { encoding: 'utf8' });
    if (conv.status !== 0) throw new Error(`freeinference_week.py: ${(conv.stderr || '').trim().split('\n').slice(-2).join(' | ')}`);
    const R = JSON.parse(fs.readFileSync(ref, 'utf8'));
    expect(R.requests === 6859 && R.sessions === 80, `the week's 6,859 requests in 80 sessions (got ${R.requests}, ${R.sessions})`);
    // KV reuse: the TTL replay at 256-token blocks against the release's own replay at 16 (same rule: a read hits while
    // the previous read is in flight or completed within the TTL)
    const TTLS = { '1s': 1, '10s': 10, '30s': 30, '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400, none: null };
    const kv = run(AIINFRA, ['inference', 'kv-tiers', '--trace', trace, '--model', 'glm-5.1', '--gpu', 'H200', '--tp', '8', '--ttls', Object.values(TTLS).map(x => x ?? 'none').join(',')]);
    expect(kv.out.inputs.block === 256 && kv.out.inputs.blockSource === 'trace' && !kv.out.inputs.warning, `the 256-token blocks read from the trace (got ${kv.out.inputs.block}, ${kv.out.inputs.blockSource})`);
    const worst = Math.max(...kv.out.byTtl.map((x, i) => Math.abs(x.unlimited - R.releaseReplayTtlOnly[Object.keys(TTLS)[i]])));
    expect(worst < 0.005, `the hit rate within half a point of the release's replay at every TTL (worst ${(100 * worst).toFixed(2)} points)`);
    // the agent profile: the hit rate the providers report, counting only those that report it
    const st = run(AIINFRA, ['agentic', 'stats', trace]);
    expect(st.out.requests === 6859 && st.out.sessions === 80, `6,859 calls in 80 sessions (got ${st.out.requests}, ${st.out.sessions})`);
    expect(Math.abs(st.out.cacheHit - R.cacheReadShareReported) < 0.005, `a cache hit within half a point of the cache reads the providers report, ${(100 * R.cacheReadShareReported).toFixed(1)}% (got ${(100 * st.out.cacheHit).toFixed(1)}%)`);
    expect(Math.abs(st.out.cacheReported - R.reportedShare) < 1e-9, `the share of calls that report cache reads (${R.reportedShare.toFixed(3)})`);
    const at = k => kv.out.byTtl[Object.keys(TTLS).indexOf(k)].unlimited;
    return { metrics: { requests: R.requests, hit1s: +at('1s').toFixed(3), hit5m: +at('5m').toFixed(3), hitNoTtl: +at('none').toFixed(3), releaseReplay5m: +R.releaseReplayTtlOnly['5m'].toFixed(3), worstTtlGapPoints: +(100 * worst).toFixed(2),
      providerCacheReads: +R.cacheReadShareReported.toFixed(3), agenticCacheHit: +st.out.cacheHit.toFixed(3), nullsAsZeroWouldSay: +R.cacheReadShareNullsAsZero.toFixed(3) },
    commands: [`python3 -I validation/public/freeinference_week.py --week $DATA/freeinference/2026-06-07_2026-06-13 --out $OUT/freeinference-week.jsonl --group 16`, kv.command, st.command] };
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
