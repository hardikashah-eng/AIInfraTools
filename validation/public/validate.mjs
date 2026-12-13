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
// Licenses: Azure LLM traces, Philly and AcmeTrace CC BY 4.0; Alibaba clusterdata traces as published by Alibaba; BurstGPT CC BY 4.0; Chutes CC BY 4.0; Mooncake traces Apache-2.0;
// MLPerf results are MLCommons publications (derived numbers are unverified by MLCommons); the FreeInference agent trace
// and its cache replay CC BY 4.0 (Nixon et al., arXiv:2612.11778); the SwissAI serving trace as its dataset card states (license tag "other").
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const AIINFRA = path.join(ROOT, 'bin', 'aiinfra.mjs'), FLEETOPS = path.join(ROOT, 'fleetops', 'tools', 'fleetops.mjs'), LEDGER = path.join(ROOT, 'gpu-ledger', 'tools', 'ledger.mjs');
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

const SWISSAI_BYTES = 300 * 1024 * 1024; // the prefix of trace.jsonl the swissai step reads
const GENTD26 = ['basemodel_update_latency_anon', 'controlnet_latency_data_anon', 'lora_request_trace', 'lora_update_latency_anon', 'model_predict_data_anon',
  'pipeline_inference_data_anon', 'pipeline_update_latency_anon', 'pod_gpu_duty_cycle_anon', 'pod_gpu_memory_used_bytes_anon', 'pod_memory_util_anon', 'qps', 'queue_rt_raw_anon', 'queue_size_raw_anon'];
export const DATASETS = {
  // the week itself is on Hugging Face: the step fetches it (fetchOne), so only the release's replay is listed here
  freeinference: { what: 'FreeInference agent trace, one week (2026-06-07): 6,859 agent requests with 16-token prefix blocks, and the release\'s own cache replay', files: {
    'freeinference/2026-06-07_2026-06-13/tallies.parquet': `${RAW}/HarvardMadSys/freeinference_agentic_trace/main/data/v1/simulation/2026-06-07_2026-06-13/tallies.parquet` } },
  azure: { what: 'Azure LLM inference traces 2023 (code and conversation, one hour each)', files: { 'AzureLLMInferenceTrace_code.csv': `${RAW}/Azure/AzurePublicDataset/master/data/AzureLLMInferenceTrace_code.csv`, 'AzureLLMInferenceTrace_conv.csv': `${RAW}/Azure/AzurePublicDataset/master/data/AzureLLMInferenceTrace_conv.csv` } },
  maas: { what: 'Alibaba MaaS 2026: six months of production LLM inference instances (one daily shard, pulled from the archive by range requests)', files: { 'maas/app_cases.json': `${RAW}/alibaba/clusterdata/master/cluster-trace-v2026-maas/data/app_cases.json` } },
  burstgpt: { what: 'BurstGPT: ChatGPT and GPT-4 requests from an Azure OpenAI deployment (first 1.4M)', files: { 'BurstGPT_1.csv': `${RAW}/HPMLL/BurstGPT/main/data/BurstGPT_1.csv` } },
  chutes: { what: 'Chutes (Harvard MadSys, CC BY 4.0): a year of production LLM requests; the paper\'s TTFT-by-cache table', files: { 'chutes/ttft_by_input_cached.parquet': `${RAW}/HarvardMadSys/chutes_workload/main/data/paper/cache/ttft_by_input_cached.parquet` } },
  mooncake: { what: 'Mooncake (Kimi) traces with prefix-block hashes: conversation and tool-agent', files: { 'conversation_trace.jsonl': `${RAW}/kvcache-ai/Mooncake/main/FAST25-release/traces/conversation_trace.jsonl`, 'toolagent_trace.jsonl': `${RAW}/kvcache-ai/Mooncake/main/FAST25-release/traces/toolagent_trace.jsonl` } },
  rcaeval: { what: 'RCAEval RE2-OB: 90 faults injected into Online Boutique services, each with its root-cause service (metrics, through rcaeval_cases.py)', files: {} },
  acme: { what: 'AcmeTrace Kalos: 3 months of LLM-development jobs on a 1,416-GPU A100 cluster', files: { 'trace_kalos.csv': `${RAW}/InternLM/AcmeTrace/main/data/job_trace/trace_kalos.csv` } },
  // OpenRCA's telemetry is a Google Drive folder no script can fetch without a browser session: the step runs on a local
  // copy under --data (openrca/dataset/Bank/Bank, as the dataset download script lays it out, or openrca/Bank). The published
  // RCA-agent's predictions for the same tasks come from GitHub.
  openrca: { what: 'OpenRCA Bank: 136 labeled failures in 21 days of a banking system\'s KPIs, spans and logs (telemetry: a local copy)', files: { 'openrca/agent-Bank.csv': `${RAW}/microsoft/OpenRCA/main/rca/archive/agent-Bank.csv` } },
  mlperf: { what: 'MLPerf Inference v5.0 Llama 2 70B Server results (H100, H200, B200, MI325X)', files: Object.fromEntries(['closed/NVIDIA/results/DGX-H100_H100-SXM-80GBx8_TRT', 'closed/NVIDIA/results/H200-SXM-141GBx8_TRT', 'closed/NVIDIA/results/B200-SXM-180GBx8_TRT', 'closed/AMD/results/8xMI325X_2xEPYC_9575F']
    .map(s => [`mlperf/${s}/llama2-70b-99/Server/performance/run_1/mlperf_log_summary.txt`, `${MLP}/${s}/llama2-70b-99/Server/performance/run_1/mlperf_log_summary.txt`])) },
  gentd26: { what: 'Alibaba GenTD26: a Stable Diffusion serving system, gateway to GPU (about 23 hours) and its app trace (3 weeks)', files: Object.fromEntries(GENTD26.map(n => [`gentd26/${n}.tar.gz`, `${RAW}/alibaba/clusterdata/master/cluster-trace-v2026-GenAI/${n}.tar.gz`])) },
  // a prefix of whole lines of the 7 GB trace.jsonl on Hugging Face (range request), fetched by the step itself
  swissai: { what: 'SwissAI serving trace 2025 (ETH EASL): requests to the Swiss AI gateway with model, status and timing; the first 300 MB', files: {} },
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
  const shown = `${script === AIINFRA ? 'aiinfra' : script === FLEETOPS ? 'fleetops' : script === LEDGER ? 'gpu-ledger' : path.basename(script)} ${argv.join(' ')}`.replaceAll(DATA, '$DATA').replaceAll(OUT, '$OUT');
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
  { id: 'maas', needs: ['maas'], title: 'Alibaba MaaS 2026: allocated GPU-hours, idle and idle serving replicas against the trace itself', go() {
    // one instance_daily shard out of the 10.5 GB zip (HTTP range requests, DuckDB), a week of it as CSV, and the trace's own numbers
    // not -I: that also hides the user site-packages, where `pip install duckdb` puts DuckDB on a CI runner
    const x = spawnSync('python3', [path.join(ROOT, 'validation', 'public', 'maas_extract.py'), O('maas'), '--days', '140-146'], { encoding: 'utf8', maxBuffer: 1 << 26, cwd: OUT });
    if (x.status === 3 || x.error) return { skipped: `maas_extract.py: ${(x.stderr || x.error?.message || '').trim().split('\n').pop() || 'needs Python and DuckDB'}` };
    if (x.status !== 0) throw new Error(`maas_extract.py exited ${x.status}: ${(x.stderr || '').trim().split('\n').slice(-3).join(' | ')}`);
    const truth = JSON.parse(x.stdout), U = O('maas/usage.jsonl'), cmds = [];
    fs.rmSync(U, { force: true });
    cmds.push(run(LEDGER, ['import', 'maas', truth.csv, '--origin', '2026-01-01', '--out', U]).command);
    const rep = run(LEDGER, ['report', '--usage', U, '--by', 'label:workload']); cmds.push(rep.command);
    const j = rep.out, gh = j.totals.alloc / 3600, idle = j.totals.idle / j.totals.alloc;
    expect(truth.rows > 10000, `a week of instance segments in the shard (got ${truth.rows})`);
    expect(Math.abs(gh - truth.gpuHours) / truth.gpuHours < 0.001, `allocated GPU-hours as the trace sums them (${Math.round(gh)} vs ${Math.round(truth.gpuHours)})`);
    expect(Math.abs(idle - truth.idleShare) < 0.005, `idle share as the duty cycle gives it (${idle.toFixed(4)} vs ${truth.idleShare.toFixed(4)})`);
    for (const g of j.groups) {
      const t = truth.byWorkload[g.key['label:workload']];
      expect(t && Math.abs(g.alloc / 3600 - t.gpuHours) / t.gpuHours < 0.001, `${g.key['label:workload']} GPU-hours as the trace sums them`);
    }
    expect(j.coverage.busyFromGpuUtil > 0.99, 'busy marked as a duty cycle (any kernel counts)');
    fs.writeFileSync(O('maas/thresholds.json'), JSON.stringify({ minMonthlyGpuH: 0 }));
    const ins = run(LEDGER, ['insights', '--usage', U, '--thresholds', O('maas/thresholds.json')]); cmds.push(ins.command);
    const scale = (j.to - j.from) / (30 * 86400), reps = ins.out.insights.filter(i => i.kind === 'idle-replicas');
    const found = reps.reduce((a, i) => a + i.savings.gpuHMonth * scale, 0);
    expect(truth.lowBusyOnlineIdleGpuH === 0 || Math.abs(found - truth.lowBusyOnlineIdleGpuH) / truth.lowBusyOnlineIdleGpuH < 0.02, `idle serving replicas found for the online idle the trace shows (${Math.round(found)} vs ${Math.round(truth.lowBusyOnlineIdleGpuH)} GPU-h)`);
    return { metrics: { segments: truth.rows, gpuHours: Math.round(gh), idleShare: +idle.toFixed(4), traceIdleShare: +truth.idleShare.toFixed(4), idleReplicaGpuH: Math.round(found), traceLowBusyOnlineIdleGpuH: Math.round(truth.lowBusyOnlineIdleGpuH), idleReplicaInsights: reps.length, smMeasured: +truth.smMeasuredShare.toFixed(3) }, commands: [`python3 validation/public/maas_extract.py $OUT/maas --days 140-146`, ...cmds] };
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
  { id: 'chutes', needs: ['chutes'], title: 'Chutes: one model\'s window replayed, calibrated on half, checked on the other; prefix-cache benefit against the paper', go() {
    // the trace is a 91 GB Parquet file: DuckDB reads only the row groups of the window, by range requests
    if (spawnSync('python3', ['-c', 'import duckdb'], { encoding: 'utf8' }).status !== 0) return { skipped: 'needs Python with DuckDB (pip install duckdb) to read the Parquet trace' };
    const helper = path.join(ROOT, 'validation', 'public', 'chutes_window.py'), py = (...a) => {
      const r = spawnSync('python3', [helper, ...a], { encoding: 'utf8', timeout: 1800000 });
      if (r.status !== 0) throw new Error(`chutes_window.py ${a.join(' ')} exited ${r.status ?? r.signal}: ${(r.stderr || '').trim().split('\n').pop()}`);
      if (!JSON_OUT && r.stderr) process.stderr.write(r.stderr);
    };
    const R1 = 'de510462-c319-543b-9c67-00bcf807d2a7', win = D('chutes/deepseek-r1-window.csv'), tbl = D('chutes/ttft_by_input_cached.csv');
    if (!fs.existsSync(win)) py('--url', 'https://harvardsys-datasets.s3.us-east-1.amazonaws.com/2026_chutes_anonymized/chutes_trace.parquet', '--chute', R1, '--from', '1970-06-26 04:06:00', '--to', '1970-06-26 04:19:00', '--out', win);
    if (!fs.existsSync(tbl)) py('--table', D('chutes/ttft_by_input_cached.parquet'), '--out', tbl);
    const cmds = [`python3 validation/public/chutes_window.py --url …/chutes_trace.parquet --chute ${R1} --from '1970-06-26 04:06:00' --to '1970-06-26 04:19:00' --out $DATA/chutes/deepseek-r1-window.csv`];
    // DeepSeek-R1's first 12 minutes of the window: minutes 0-6 to calibrate, 6-12 to check
    const conv = (out, extra) => { const c = run(AIINFRA, ['convert-trace', win, '-o', O(out), ...extra], { json: false }); cmds.push(c.command); return c.err; };
    const sumTrain = conv('chutes-train.csv', ['--minutes', '6']); conv('chutes-test.csv', ['--start-offset', '360', '--minutes', '6']);
    const reqs = fs.readFileSync(O('chutes-test.csv'), 'utf8').trim().split('\n').length - 1, inst = +(/; (\d+) instances/.exec(sumTrain) || [])[1];
    expect(reqs > 15000, `over 15,000 DeepSeek-R1 requests in 6 minutes (got ${reqs})`);
    expect(inst >= 20 && inst <= 60, `20 to 60 serving instances (got ${inst})`);
    const graph = path.join(ROOT, 'validation', 'public', 'chutes-r1.graph.json');
    const before = run(AIINFRA, ['fleetscope', 'run', '--graph', graph, '--trace', O('chutes-test.csv')]); cmds.push(before.command);
    const cal = run(AIINFRA, ['fleetscope', 'calibrate', '--graph', graph, '--trace', O('chutes-train.csv'), '-o', O('chutes-r1-calibrated.json')]); cmds.push(cal.command);
    const after = run(AIINFRA, ['fleetscope', 'run', '--graph', O('chutes-r1-calibrated.json'), '--trace', O('chutes-test.csv')]); cmds.push(after.command);
    const b = before.out.fleet[0].recorded, a = after.out.fleet[0].recorded;
    expect(b && a && a.compared >= 200, `at least 200 held-out requests with a recorded TTFT (got ${a && a.compared})`);
    expect(cal.out.calib.overheadS > 0.2, `a fixed first-token overhead found in the recorded TTFT (got ${cal.out.calib.overheadS} s)`);
    expect(Math.abs(a.errP50) <= 0.2 && Math.abs(a.errTpotP50) <= 0.2, `the calibrated pool within 20% of the held-out TTFT and TPOT p50 (got ${(a.errP50 * 100).toFixed(0)}% and ${(a.errTpotP50 * 100).toFixed(0)}%)`);
    // prefix-cache benefit: TTFT uncached / 90% cached for 64k-token prompts, simulated at light load vs the paper's table
    const req = createRequire(path.join(ROOT, 'fleetscope', 'src', 'x.js')), E = req('./engine.js');
    const ratio = file => {
      const g = JSON.parse(fs.readFileSync(file, 'utf8')), med = f => { const tr = Array.from({ length: 60 }, (_, i) => ({ t: i * 2, isl: 64000, osl: 100, cached: Math.round(f * 64000) })), x = E.simulate(E.compileGraph(g, () => tr).spec).reqs.map(q => q.ttft).filter(Number.isFinite).sort((p, q) => p - q); return x[x.length >> 1]; };
      return med(0) / med(0.9);
    };
    const rows = fs.readFileSync(tbl, 'utf8').trim().split('\n').slice(1).map(l => l.split(',').map(Number)), cell = f => rows.find(r => r[0] === 64 && Math.abs(r[1] - f) < 1e-9)[3];
    const measured = cell(0) / cell(0.9), un = ratio(graph), ca = ratio(O('chutes-r1-calibrated.json'));
    expect(Math.abs(Math.log(ca / measured)) <= Math.log(2), `the calibrated cache benefit within 2x of the paper's (${ca.toFixed(1)}x vs ${measured.toFixed(1)}x)`);
    return { metrics: { requests: reqs, instances: inst, heldOut: a.compared, ttftP50Recorded: +a.ttftP50.toFixed(3), errP50Before: +b.errP50.toFixed(2), errP50After: +a.errP50.toFixed(2), errTpotP50Before: +b.errTpotP50.toFixed(2), errTpotP50After: +a.errTpotP50.toFixed(2), overheadS: cal.out.calib.overheadS, cacheBenefit64kPaper: +measured.toFixed(2), cacheBenefit64kUncalibrated: +un.toFixed(2), cacheBenefit64kCalibrated: +ca.toFixed(2) }, commands: cmds };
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
  { id: 'openrca', needs: ['openrca'], title: 'OpenRCA Bank: which component failed, why and when, scored the way OpenRCA scores, against its published RCA-agent', go() {
    const sys = ['openrca/dataset/Bank/Bank', 'openrca/dataset/Bank', 'openrca/Bank'].map(D).find(d => fs.existsSync(path.join(d, 'record.csv')) && fs.existsSync(path.join(d, 'query.csv')));
    if (!sys) return { skipped: 'no local OpenRCA telemetry: download the Bank folder from the Google Drive folder in OpenRCA\'s README and put it under --data as openrca/dataset/Bank/Bank' };
    const S = O('stores/openrca'), labels = O('openrca-labels.jsonl'), cmds = [];
    fs.rmSync(S, { recursive: true, force: true });
    const imp = run(FLEETOPS, ['data', 'import', 'openrca', sys, '--store', S, '--labels-out', labels, '--baseline', D('openrca/agent-Bank.csv')], { timeoutMs: 4 * 3600 * 1000 });
    cmds.push(imp.command);
    expect(imp.out.labels?.tasks === 136, `136 labeled tasks (got ${imp.out.labels?.tasks})`);
    expect(imp.out.labels.baseline === 136, `the published agent's prediction for every task (got ${imp.out.labels.baseline})`);
    const ev = run(FLEETOPS, ['rca', 'eval', '--store', S, '--labels', labels], { timeoutMs: 3600 * 1000 });
    cmds.push(ev.command);
    const ours = ev.out.evaluation.localization, base = ev.out.evaluation.baseline;
    expect(base.score > 0.2 && base.score < 0.25, `the published RCA-agent's archived predictions score about 0.22 (got ${base.score})`);
    expect(ours.score > base.score, `fleetops scores above the published RCA-agent (${ours.score} vs ${base.score})`);
    expect(ours.per.component.accuracy >= 0.35, `the failing component found in at least 35% of its scoring points (got ${ours.per.component.accuracy})`);
    return { metrics: { tasks: ours.tasks, score: ours.score, baselineScore: base.score, component: ours.per.component.accuracy, reason: ours.per.reason.accuracy, time: ours.per.time.accuracy, fullyCorrect: ours.fullyCorrect }, commands: cmds };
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
  { id: 'gentd26', needs: ['gentd26'], title: 'GenTD26: a diffusion serving system\'s gateway, model loads and pod GPUs; incidents and their causes', go() {
    const dir = O('gentd26'); fs.mkdirSync(dir, { recursive: true });
    for (const n of GENTD26) {
      const x = spawnSync('tar', ['xzf', D(`gentd26/${n}.tar.gz`), '-C', dir, '--exclude', '._*'], { encoding: 'utf8' });
      if (x.status !== 0) throw new Error(`tar ${n}: ${x.stderr}`);
    }
    const S = O('stores/gentd26'), cmds = [];
    cmds.push(run(FLEETOPS, ['data', 'import', 'gentd26', dir, '--store', S]).command);
    const sum = run(FLEETOPS, ['data', 'summary', '--store', S]).out.summary;
    expect(sum.device?.records > 100000, `over 100,000 pod GPU samples (got ${sum.device?.records})`);
    expect(sum.gateway?.records > 5000, `over 5,000 gateway windows (got ${sum.gateway?.records})`);
    const q = (k, w) => run(FLEETOPS, ['data', 'query', k, '--store', S, ...w.flatMap(x => ['--where', x]), '--limit', '1000000']).out;
    const pods = new Set((q('device', []).records || []).map(r => r.node));
    expect(pods.size >= 130 && pods.size <= 160, `about 143 pods with GPU samples (got ${pods.size})`);
    const pipe = q('gateway', ['model=sd-pipeline']).records || [], hours = (Math.max(...pipe.map(r => r.t)) - Math.min(...pipe.map(r => r.t))) / 3600;
    expect(hours > 20 && hours < 25, `about 23 hours of the serving system (got ${hours.toFixed(1)})`);
    const app = q('gateway', ['gateway=gentd26-app', 'model=all']).records || [];
    const reqs = app.reduce((t, r) => t + (r.requests || 0), 0), failed = app.reduce((t, r) => t + (r.failed || 0), 0), unfinished = app.reduce((t, r) => t + (r.unfinished || 0), 0);
    const failRate = failed / (reqs - unfinished);
    expect(Math.abs(failRate - 398 / 26790) < 0.002, `the app trace's failure rate about 1.5% (got ${(failRate * 100).toFixed(2)}%)`);
    const det = run(FLEETOPS, ['rca', 'detect', '--store', S, '--diagnose']);
    cmds.push(det.command.replace(' --json', ''));
    const ds = det.out.incidents || [], tops = ds.map(d => (d.hypotheses[0] || {}).rule || 'none');
    expect(ds.length >= 1 && ds.length <= 60, `a bounded number of incidents over the three weeks (got ${ds.length})`);
    expect(ds.some(d => d.incident.symptom === 'errors'), 'failure bursts found as errors incidents');
    expect(!tops.includes('change'), 'no incident blamed on a change: model and LoRA loads are routine, not changes');
    expect(!ds.some(d => d.incident.pool === 'gentd26/sd-pipeline'), 'no incident on the serving system itself: its latency holds steady over the 23 hours');
    return { metrics: { pods: pods.size, hours: +hours.toFixed(1), gatewayWindows: sum.gateway.records, appRequests: reqs, appFailRate: +failRate.toFixed(4),
      incidents: ds.length, errors: ds.filter(d => d.incident.symptom === 'errors').length, latency: ds.filter(d => d.incident.symptom === 'latency').length,
      causes: Object.entries(tops.reduce((m, k) => ({ ...m, [k]: (m[k] || 0) + 1 }), {})).map(([k, v]) => `${k} ${v}`).join(' ') }, commands: cmds };
  } },
  { id: 'swissai', needs: ['swissai'], title: 'SwissAI serving trace: availability per model and error incidents, on a prefix of the 2025 trace', go() {
    // whole lines from the first SWISSAI_BYTES of trace.jsonl: a range request, not the 7 GB file
    const f = D('swissai/trace-prefix.jsonl'), url = 'https://huggingface.co/datasets/eth-easl/swissai-serving-trace/resolve/main/trace.jsonl';
    if (!fs.existsSync(f)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const x = spawnSync('curl', ['-fsSL', '--retry', '2', '--max-time', '900', '-r', `0-${SWISSAI_BYTES - 1}`, '-o', `${f}.part`, url], { encoding: 'utf8' });
      if (x.status !== 0) { fs.rmSync(`${f}.part`, { force: true }); return { skipped: `download failed: ${(x.stderr || x.error?.message || `curl exit ${x.status}`).trim().split('\n').pop()}` }; }
      const buf = fs.readFileSync(`${f}.part`), cut = buf.lastIndexOf(10);
      fs.writeFileSync(f, cut >= 0 ? buf.subarray(0, cut + 1) : buf); fs.rmSync(`${f}.part`, { force: true });
    }
    const S = O('stores/swissai'), cmds = [];
    fs.rmSync(S, { recursive: true, force: true });
    const imp = run(FLEETOPS, ['data', 'import', 'swissai', f, '--store', S]);
    cmds.push(imp.command.replace(' --json', ''));
    const st = imp.out.swissai, share = st.failed / st.requests;
    expect(st.requests > 300000, `over 300,000 requests in the prefix (got ${st.requests})`);
    expect(st.models >= 5, `several models (got ${st.models})`);
    expect(share > 0.01 && share < 0.4, `a failure share near the month's 8.7% (got ${(100 * share).toFixed(1)}%)`);
    expect(st.bad <= 1 && st.skipped === 0, `every line read (bad ${st.bad}, skipped ${st.skipped})`);
    const av = run(FLEETOPS, ['availability', '--store', S, '--slo', '99.5']);
    cmds.push(av.command.replace(' --json', ''));
    const a = av.out.availability;
    expect(a.exact, 'availability from exact request and failure counts');
    expect(a.fleet.withAll.requests === st.requests && a.fleet.withAll.failed === st.failed, `every request counted once (${a.fleet.withAll.requests} of ${st.requests}, ${a.fleet.withAll.failed} of ${st.failed} failed)`);
    expect(Math.abs(a.fleet.withAll.availability - (1 - share)) < 1e-4, 'fleet availability is 1 − the failure share');
    for (const m of a.models) expect(m.requests >= 200 && m.failed < m.requests, `${m.model}: judged models have volume and at least one success`);
    const det = run(FLEETOPS, ['rca', 'detect', '--store', S, '--from', String(Math.floor(st.from)), '--to', String(Math.ceil(st.to) + 300)]);
    cmds.push(det.command.replace(' --json', ''));
    const inc = det.out.incidents || [], err = inc.filter(i => i.symptom === 'errors'), never = new Set(a.neverServed.map(x => `swissai/${x.model}`));
    expect(err.length >= 1 && err.length <= 150, `a bounded number of error incidents (got ${err.length})`);
    expect(inc.every(i => i.to - i.from <= 24 * 3600), `no incident held open for more than a day (longest ${(Math.max(...inc.map(i => i.to - i.from)) / 3600).toFixed(1)} h)`);
    expect(!inc.some(i => never.has(i.pool)), 'no incident on a model that never served a request');
    const top = a.models[0];
    return { metrics: { requests: st.requests, models: st.models, failShare: +share.toFixed(4), judged: a.models.length, breached: a.fleet.breached, neverServed: a.neverServed.length,
      topModel: top ? `${top.model} ${(100 * top.availability).toFixed(2)}%` : null, errorIncidents: err.length, latencyIncidents: inc.length - err.length,
      longestIncidentH: inc.length ? +(Math.max(...inc.map(i => i.to - i.from)) / 3600).toFixed(1) : 0 }, commands: cmds };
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
