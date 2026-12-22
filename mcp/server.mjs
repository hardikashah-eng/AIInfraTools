#!/usr/bin/env node
// AIInfraTools as an MCP server (stdio, JSON-RPC 2.0, one message per line). No dependencies.
//
//   npx aiinfra-tools mcp            or   node mcp/server.mjs
//
// Each typed tool runs the matching CLI command with --json; run_command runs any other read-only command (catalog.mjs
// lists every command and how it is reached). Where the output has a schema in schemas/, the tool declares it as its
// outputSchema; JSON results come back as structuredContent too.
//
// Safety: this server only reads, simulates and plans. Nothing it exposes changes a cluster, pages anyone or
// approves an action: there is no --live, --apply, approve or execute here. Proposals land in the approval queue for
// a person (gpu-health actions approve, fleetops … --live) outside the model's reach.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS as CLI } from '../bin/aiinfra.mjs';
import { inferenceTools } from './inference.mjs';
import { RUNNABLE, runArgv } from './catalog.mjs';
import { SAVED } from '../fleetops/src/query/saved.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const schema = id => { try { const s = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas', `${id}.schema.json`), 'utf8')); delete s.$schema; delete s.$id; return s.type === 'object' ? s : null; } catch { return null; } };

const str = (description, extra = {}) => Object.assign({ type: 'string', description }, extra);
const num = (description, extra = {}) => Object.assign({ type: 'number', description }, extra);
const T = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }; // writes local files only
const opt = (args, flag, v) => (v === undefined || v === null || v === '' ? args : args.concat(flag, String(v)));
const workload = (a, i) => ['isl', 'osl', 'ttft', 'tpot', 'rate'].reduce((x, k) => opt(x, `--${k}`, i[k]), a);
const WL = {
  isl: num('Median prompt tokens per request', { default: 2000 }), osl: num('Median output tokens per request', { default: 400 }),
  ttft: num('Time-to-first-token target in seconds', { default: 2 }), tpot: num('Time-per-output-token target in seconds', { default: 0.05 }),
};

export const TOOLS = [
  { name: 'list_catalog', title: 'GPUs and models the sizer knows', schema: 'sizer.list', annotations: T,
    description: 'Lists the GPU and model ids the Inference Sizer knows, with their specs. Use it to find valid ids for the other tools.',
    input: { type: 'object', properties: {} }, cli: () => ['sizer', '--list', '--json'] },
  { name: 'size_inference', title: 'GPUs needed to serve a model', schema: 'sizer.plan', annotations: T,
    description: 'How many GPUs, in what layout (TP/EP, aggregated or disaggregated prefill/decode), serve a model at TTFT and TPOT targets, and the cost per million tokens. Give compare to rank several GPUs instead; prefillGpu with decodeGpu to put prefill on one chip and decode on another; pdSearch to rank every chip alone and every prefill/decode pair of a list.',
    input: { type: 'object', required: ['model'], properties: {
      model: str('Model id, e.g. llama33-70b (see list_catalog)'), gpu: str('GPU id, e.g. H100, B200'),
      compare: { type: 'array', items: { type: 'string' }, description: 'Several GPU ids to compare, cheapest first (instead of gpu)' },
      prefillGpu: str('GPU id for the prefill pool, with decodeGpu: prefill on one chip, decode on another, against each alone'), decodeGpu: str('GPU id for the decode pool, with prefillGpu'),
      pdSearch: { type: 'array', items: { type: 'string' }, description: '2 to 8 GPU ids: every chip alone and every ordered prefill/decode pair, cheapest first' },
      inputs: { type: 'object', additionalProperties: { type: ['number', 'string', 'boolean'] }, description: 'Sizer inputs, e.g. {"conc": 800, "ttft": 1000, "tpot": 30, "avgIn": 2000, "avgOut": 400, "mode": "auto", "price": 5.5}. ttft/tpot in ms. See inference-sizer/docs/METHOD.md' } } },
    schemaFor: i => (i.pdSearch || i.prefillGpu || i.decodeGpu ? 'sizer.mixed' : i.compare ? 'sizer.compare' : 'sizer.plan'),
    cli: i => ['sizer', '--model', i.model, ...(i.pdSearch ? ['--pd-search', [].concat(i.pdSearch).join(',')] : i.prefillGpu || i.decodeGpu ? [...(i.prefillGpu ? ['--prefill-gpu', i.prefillGpu] : []), ...(i.decodeGpu ? ['--decode-gpu', i.decodeGpu] : [])] : i.compare ? ['--compare', [].concat(i.compare).join(',')] : i.gpu ? ['--gpu', i.gpu] : []),
      ...Object.entries(i.inputs || {}).flatMap(([k, v]) => ['--set', `${k}=${v}`]), '--json'] },
  { name: 'what_fits', title: 'Models that fit on given GPUs', schema: 'fleetops.serving.fit', annotations: T,
    description: 'Given GPUs and a workload, every catalog model that fits, the requests per second each carries in production (headroom, N+1 spare) and flat out, cost per million tokens and layout.',
    input: { type: 'object', required: ['gpu', 'nodes'], properties: Object.assign({ gpu: str('GPU id'), nodes: num('Number of nodes'),
      rate: num('Requests per second to carry (optional)'), rank: str('largest or throughput', { enum: ['largest', 'throughput'] }) }, WL) },
    cli: i => opt(workload(['fleetops', 'serving', 'fit', '--gpu', i.gpu, '--nodes', String(i.nodes)], i), '--rank', i.rank).concat('--json') },
  { name: 'model_capacity', title: 'Load one model carries on given GPUs', schema: 'fleetops.serving.capacity', annotations: T,
    description: 'The most load one model carries on given GPUs within the targets: requests per second, concurrency, longest prompt, layout.',
    input: { type: 'object', required: ['model', 'gpu', 'nodes'], properties: Object.assign({ model: str('Model id'), gpu: str('GPU id'), nodes: num('Number of nodes') }, WL) },
    cli: i => workload(['fleetops', 'serving', 'capacity', '--model', i.model, '--gpu', i.gpu, '--nodes', String(i.nodes)], i).concat('--json') },
  { name: 'fleetscope_templates', title: 'FleetScope scenario templates', schema: 'fleetscope.templates', annotations: T,
    description: 'Lists FleetScope\'s scenario templates (hybrid fleets with traffic) to run or ask about.',
    input: { type: 'object', properties: {} }, cli: () => ['fleetscope', 'templates', '--json'] },
  { name: 'fleetscope_run', title: 'Simulate a fleet scenario', schema: 'fleetscope.run', annotations: T,
    description: 'Replays a scenario\'s traffic on its modelled fleet: SLO attainment, TTFT/TPOT p99, bottlenecks and cost per pool.',
    input: { type: 'object', required: ['template'], properties: { template: str('Template id (fleetscope_templates)') } },
    cli: i => ['fleetscope', 'run', '--template', i.template, '--json'] },
  { name: 'fleetscope_ask', title: 'Ask a what-if about a fleet', schema: 'fleetscope.ask', annotations: T,
    description: 'Applies a plain-English what-if ("the cloud link drops to 25 Gbps and traffic doubles") to a scenario and reports the effect.',
    input: { type: 'object', required: ['question', 'template'], properties: { question: str('The what-if, in plain English'), template: str('Template id') } },
    cli: i => ['fleetscope', 'ask', i.question, '--template', i.template, '--json'] },
  { name: 'gpu_health_analyze', title: 'GPU health, efficiency and savings', schema: 'gpu-health.analyze', annotations: WRITES,
    description: 'Analyzes GPU samples (DCGM/nvidia-smi as JSON lines) and jobs: health problems, idle and underused GPUs, savings. Proposes fixes into the approval queue in the state folder; a person approves them outside this server.',
    input: { type: 'object', required: ['samples', 'jobs', 'state'], properties: { samples: str('Path to samples.jsonl'), jobs: str('Path to jobs.json'), state: str('State folder (created if missing)') } },
    cli: i => ['gpu-health', 'analyze', '--samples', i.samples, '--jobs', i.jobs, '--state', i.state, '--json'] },
  { name: 'ledger_report', title: 'GPU-hours and cost by owner', schema: 'ledger.report', annotations: T,
    description: 'GPU-hours and cost by org, team, person or use case, split into useful, idle and lost.',
    input: { type: 'object', required: ['usage', 'config'], properties: { usage: str('Path to usage.jsonl'), config: str('Path to the ledger config JSON'), by: str('Grouping, e.g. org,team', { default: 'org,team' }) } },
    cli: i => ['ledger', 'report', '--usage', i.usage, '--config', i.config, '--by', i.by || 'org,team', '--format', 'json'] },
  { name: 'ledger_insights', title: 'Where to save on GPUs', schema: 'ledger.insights', annotations: T,
    description: 'Ranked savings (idle timeouts, wrong GPU type, oversized serving, commitments…), each with an owner and how it was worked out.',
    input: { type: 'object', required: ['usage', 'config'], properties: { usage: str('Path to usage.jsonl'), config: str('Path to the ledger config JSON') } },
    cli: i => ['ledger', 'insights', '--usage', i.usage, '--config', i.config, '--json'] },
  { name: 'harness_waste', title: 'Where agents waste tokens and money', annotations: T,
    description: 'Reads Claude Code transcripts, Codex rollouts, OpenTelemetry GenAI/OpenInference spans or Langfuse exports and reports avoidable tokens and cost by cause (cache misses, oversized and repeated tool output, retry loops, unused tools), harness, tool and session, with fixes. Optional vLLM traces charge self-hosted calls their GPU time. Keeps counts only.',
    input: { type: 'object', required: ['paths'], properties: { paths: str('Files or folders, comma-separated'), prices: str('Price file ($/M tokens per model); examples are used without it'),
      engine: str('vLLM OTLP traces, for GPU time'), replicas: str('Replica GPUs and $/GPU-h (JSON)'), outcomes: str('Session outcomes (JSON or CSV)'), since: str('Only calls after this, e.g. 7d') } },
    cli: i => ['harness-ledger', 'report', ...String(i.paths).split(',').map(s => s.trim()).filter(Boolean)]
      .concat(...[['prices', i.prices], ['engine', i.engine], ['replicas', i.replicas], ['outcomes', i.outcomes], ['since', i.since]].filter(([, v]) => v).map(([k, v]) => [`--${k}`, String(v)]), '--json') },
  { name: 'agent_economics', title: 'Cost per resolved agent task, and self-host vs API', schema: 'harness-ledger.economics', annotations: T,
    description: 'From agent logs or traces (the same inputs as harness_waste): cost per resolved task, fixes ranked by what they save per resolved task, and, with selfHostModel and gpu, the GPU-hour price under which self-hosting an open model beats the API (sized with the Inference Sizer for the busiest day). opencost uses OpenCost\'s measured cost per token instead. A model, not a purchase recommendation.',
    input: { type: 'object', required: ['paths'], properties: { paths: str('Files or folders, comma-separated'), outcomes: str('Session outcomes (JSON or CSV)'), prices: str('Price file ($/M tokens per model), or "relative"'),
      selfHostModel: str('Open model from the sizer catalog, e.g. deepseek-v3'), gpu: str('GPU from the sizer catalog, e.g. H200'), gpuRate: num('$ per GPU-hour, for the monthly cost and the volume where self-hosting wins'),
      selfHostSuccessRate: num('The open model\'s task success rate (0–1), e.g. from SWE-bench'), opencost: str('OpenCost /inferenceCost/total answer (file) for measured self-host cost'), opencostModel: str('Which OpenCost model to use'),
      calibration: str('Sizer calibration profile (fleetops) for measured efficiencies'), days: num('Days the input covers'), tasksPerDay: num('Volume to plan for') } },
    cli: i => ['harness-ledger', 'economics', ...String(i.paths).split(',').map(s => s.trim()).filter(Boolean)]
      .concat(...[['outcomes', i.outcomes], ['prices', i.prices], ['self-host-model', i.selfHostModel], ['gpu', i.gpu], ['gpu-rate', i.gpuRate], ['self-host-success-rate', i.selfHostSuccessRate],
        ['opencost', i.opencost], ['opencost-model', i.opencostModel], ['calibration', i.calibration], ['days', i.days], ['tasks-per-day', i.tasksPerDay]].filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [`--${k}`, String(v)]), '--json') },
  { name: 'workload_assess', title: 'Assess an agent workload across the stack', schema: 'harness-ledger.assess', annotations: T,
    description: 'From agent logs or traces (the same inputs as harness_waste): workload classes (critical, realtime, agentic, reasoning, batch) with input:output token ratios and what bounds each (prefill, decode, KV cache); the prefix-cache doctor (hit rate now and reachable, which part of the prompt breaks the cache when request bodies are given, the engine\'s own hit rate from its metrics); and, per goal, every change across prompt, cache, harness, context, agent, model, serving, GPU and scheduling that moves it, with the best combinations. Model estimates; reads only.',
    input: { type: 'object', required: ['paths'], properties: { paths: str('Files or folders, comma-separated'), goals: str('Comma-separated: ttft, tpot, e2e, cost, gpus, throughput', { default: 'ttft,cost' }),
      requests: str('Request bodies (JSON lines) for the prefix-cache doctor'), engineMetrics: str('Engine Prometheus metrics (file) for its prefix-cache hit rate'), classMap: str('Class map JSON file (critical, batch, … → field:glob patterns)'),
      model: str('Self-hosted: open model from the sizer catalog'), gpu: str('Self-hosted: GPU from the sizer catalog'), gpus: num('Self-hosted: GPUs in the fleet'), gpuRate: num('$ per GPU-hour') } },
    cli: i => ['harness-ledger', 'assess', ...String(i.paths).split(',').map(s => s.trim()).filter(Boolean)]
      .concat(...[['goals', i.goals], ['requests', i.requests], ['engine-metrics', i.engineMetrics], ['class-map', i.classMap], ['model', i.model], ['gpu', i.gpu], ['gpus', i.gpus], ['gpu-rate', i.gpuRate]]
        .filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [`--${k}`, String(v)]), '--json') },
  { name: 'optimize_metric', title: 'Every change that moves TTFT, TPOT, cost or GPUs, and a dry run', schema: 'harness-ledger.advise', annotations: T,
    description: 'For one goal (ttft, tpot, e2e, cost, gpus, throughput): every change across the stack that moves it, each measured on the recorded calls changed as the change would change them (prompt layout, cache lifetime, tool-output caps, on-demand tool definitions, compaction, step caps, reasoning budgets, batch scheduling; self-hosted: prefix-aware routing, FP8/FP4 weights, FP8 KV cache, speculative decoding, priority scheduling, disaggregation, another GPU or model), its quality risk, the best combination, the best at no extra cost and the best with no quality risk. simulate runs a dry run of the listed change ids: before and after for every metric, how to make each change and how to verify it. Nothing is changed.',
    input: { type: 'object', required: ['paths', 'goal'], properties: { paths: str('Files or folders, comma-separated'), goal: str('ttft, tpot, e2e, cost, gpus or throughput'),
      simulate: str('Dry run of these change ids, comma-separated (from a previous answer), or "best" / "safe"'), model: str('Self-hosted: open model from the sizer catalog'), gpu: str('Self-hosted: GPU from the sizer catalog'),
      gpus: num('Self-hosted: GPUs in the fleet'), gpuRate: num('$ per GPU-hour'), maxCostIncrease: num('The best combination may raise cost by at most this share (0.1 = 10%)'), engineMetrics: str('Engine Prometheus metrics (file)') } },
    cli: i => ['harness-ledger', 'advise', ...String(i.paths).split(',').map(s => s.trim()).filter(Boolean)]
      .concat(...[['goal', i.goal], ['apply', i.simulate], ['model', i.model], ['gpu', i.gpu], ['gpus', i.gpus], ['gpu-rate', i.gpuRate], ['max-cost-increase', i.maxCostIncrease], ['engine-metrics', i.engineMetrics]]
        .filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [`--${k}`, String(v)]), '--json') },
  { name: 'list_suggestions', title: 'The changes worth making to an agent workload, ranked', schema: 'harness-ledger.suggest', annotations: T,
    description: 'From agent logs or traces: the changes worth making (prompt layout, cache lifetime, tool-output caps, compaction, serving and model options when self-hosted, and the exact prompt-cache breaks found in request bodies), each with its effect on TTFT, TPOT or cost, its quality risk, whether the effect is counted from the traces or modelled, the sessions most affected, and the dry-run command. Reads only: it neither reads nor records which suggestions were accepted or dismissed.',
    input: { type: 'object', required: ['paths'], properties: { paths: str('Files or folders, comma-separated'), goals: str('Comma-separated goals', { default: 'ttft,cost' }), requests: str('Request bodies (JSON lines)'),
      minGain: num('Smallest relative effect worth raising (0.05 = 5%)'), model: str('Self-hosted: open model from the sizer catalog'), gpu: str('Self-hosted: GPU from the sizer catalog') } },
    cli: i => ['harness-ledger', 'suggest', ...String(i.paths).split(',').map(s => s.trim()).filter(Boolean)]
      .concat(...[['goals', i.goals], ['requests', i.requests], ['min-gain', i.minGain], ['model', i.model], ['gpu', i.gpu]].filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [`--${k}`, String(v)]), '--no-state', '--json') },
  { name: 'infra_report', title: 'Plan → verify → account on one page', schema: 'aiinfra.report', annotations: T,
    description: 'One page from what the tools already keep in a fleetops store: the Inference Sizer\'s GPU count for a model on a GPU before and after the store\'s measured calibration, the last shadow verdict (decision, metric effects, prediction vs measurement), the last promotion, each canary\'s share and any step waiting for a person\'s approval, and, with harness (an agent trace, or "demo"), cost per resolved task and self-hosting economics sized with the calibration. Reads only.',
    input: { type: 'object', properties: { store: str('fleetops store folder'), model: str('Model from the sizer catalog, e.g. llama33-70b (defaults to the only calibrated one)'), gpu: str('GPU from the sizer catalog, e.g. H200'),
      harness: str('Agent trace (file or folder) for economics, or "demo"'), outcomes: str('Session outcomes (JSON or CSV)'), gpuRate: num('$ per GPU-hour'), days: num('Days the trace covers'), tasksPerDay: num('Volume to plan for') } },
    cli: i => ['report'].concat(...[['store', i.store], ['model', i.model], ['gpu', i.gpu], ['harness', i.harness], ['outcomes', i.outcomes], ['gpu-rate', i.gpuRate], ['days', i.days], ['tasks-per-day', i.tasksPerDay]]
      .filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [`--${k}`, String(v)]), '--json') },
  { name: 'shadow_verdict', title: 'Judge an infra change against the baseline', schema: 'fleetops.shadow.compare', schemaFor: i => (i.prom ? 'fleetops.shadow.prom' : 'fleetops.shadow.compare'), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Compares a candidate (new GPUs, engine, config, topology) with the baseline at matched load: promote, roll back or extend, with each metric\'s effect and interval and the naive number beside it. Either request records in a fleetops store (baseline/candidate as field=value selectors), or a canary\'s per-version vLLM metrics in Prometheus (prom with baselineMatchers/candidateMatchers, e.g. llm_isvc_name="chat-v2"). Sends no traffic and changes no rollout; records the verdict in the store, and with plan refits the sizer\'s calibration when the prediction was off.',
    input: { type: 'object', required: ['store'], properties: { store: str('fleetops store folder'),
      baseline: str('Baseline requests in the store, e.g. variant=baseline'), candidate: str('Candidate requests, e.g. variant=candidate'),
      prom: str('Prometheus URL (instead of store records)'), baselineMatchers: str('Prometheus label matchers for the baseline'), candidateMatchers: str('Prometheus label matchers for the candidate'),
      select: str('Matchers both versions share, e.g. namespace="llm"'), lookback: num('Seconds of canary traffic to judge', { default: 3600 }), plan: str('plan.json from shadow plan (prediction vs measurement)') } },
    cli: i => (i.prom
      ? opt(opt(opt(['fleetops', 'shadow', 'prom', '--prom', i.prom, '--baseline', i.baselineMatchers || '', '--candidate', i.candidateMatchers || '', '--store', i.store], '--select', i.select), '--lookback', i.lookback), '--plan', i.plan)
      : opt(['fleetops', 'shadow', 'compare', '--baseline', i.baseline || '', '--candidate', i.candidate || '', '--store', i.store], '--plan', i.plan)).concat('--json') },
  { name: 'canary_status', title: 'Where an llm-d canary stands', schema: 'fleetops.shadow.canary', annotations: T,
    description: 'An llm-d canary driven by the shadow judge: its share of traffic, status, a step waiting for approval, and its history. Read-only: advancing the canary or approving a step is done by a person outside this server.',
    input: { type: 'object', required: ['store', 'name'], properties: { store: str('fleetops store folder'), name: str('Canary name') } },
    cli: i => ['fleetops', 'shadow', 'canary', 'status', '--name', i.name, '--store', i.store, '--json'] },
  { name: 'rca_diagnose', title: 'Root cause of an incident', schema: 'fleetops.rca.diagnose', annotations: T,
    description: 'Ranks root-cause hypotheses for job failures, a latency regression or device faults in a window, with the evidence for each.',
    input: { type: 'object', required: ['store', 'symptom', 'from', 'to'], properties: { store: str('fleetops store folder'),
      symptom: str('What went wrong', { enum: ['job-failures', 'latency', 'device'] }), from: str('Window start (ISO time or epoch seconds)'), to: str('Window end'),
      pool: str('Serving pool, for latency'), nodes: { type: 'array', items: { type: 'string' }, description: 'Limit to these nodes' } } },
    cli: i => opt(opt(['fleetops', 'rca', 'diagnose', '--symptom', i.symptom, '--from', String(i.from), '--to', String(i.to), '--store', i.store], '--pool', i.pool), '--nodes', i.nodes && [].concat(i.nodes).join(',')).concat('--json') },
  { name: 'rca_detect', title: 'Detect incidents', annotations: T,
    description: 'Finds failure spikes and regressions in a window (CUSUM), optionally diagnosing each.',
    input: { type: 'object', required: ['store'], properties: { store: str('fleetops store folder'), from: str('Window start'), to: str('Window end'), diagnose: { type: 'boolean', description: 'Diagnose each incident' } } },
    cli: i => opt(opt(['fleetops', 'rca', 'detect', '--store', i.store], '--from', i.from), '--to', i.to).concat(i.diagnose ? ['--diagnose'] : [], '--json') },
  { name: 'power_report', title: 'Power against budget', schema: 'fleetops.power.report', annotations: T,
    description: 'IT power (p99 and peak) per rack, PDU, row and site against its budget, with headroom in nodes.',
    input: { type: 'object', required: ['store', 'budgets'], properties: { store: str('fleetops store folder'), budgets: str('Path to the power budgets JSON'), from: str('Window start'), to: str('Window end') } },
    cli: i => opt(opt(['fleetops', 'power', 'report', '--budgets', i.budgets, '--store', i.store], '--from', i.from), '--to', i.to).concat('--json') },
  { name: 'power_plan', title: 'Plan GPU power caps', schema: 'fleetops.power.plan', annotations: WRITES,
    description: 'Plans per-job GPU power caps that bring racks under budget with the least slowdown. Writes a plan file; applying it needs a person\'s approval and --live outside this server.',
    input: { type: 'object', required: ['store', 'budgets', 'out'], properties: { store: str('fleetops store folder'), budgets: str('Path to the power budgets JSON'),
      out: str('Where to write plan.json'), from: str('Window start'), to: str('Window end'), maxSlowdown: num('Largest slowdown allowed per job, e.g. 0.05') } },
    cli: i => opt(opt(opt(['fleetops', 'power', 'plan', '--budgets', i.budgets, '--store', i.store, '--out', i.out], '--from', i.from), '--to', i.to), '--max-slowdown', i.maxSlowdown).concat('--json') },
  { name: 'fix_trace_skew', title: 'Correct clock skew in traces', schema: 'fix-skew.demo', annotations: T,
    description: 'Estimates each machine\'s clock offset from OTLP/JSON traces and reports the ordering violations before and after correction (dry run: no file written).',
    input: { type: 'object', required: ['traces'], properties: { traces: str('Path to traces (JSON or JSON lines)') } },
    cli: i => ['fix-skew', i.traces, '--dry-run', '--json'] },
  { name: 'hybrid_diagnose', title: 'Why a hybrid inference request was slow or out of policy', annotations: T,
    description: 'Hybrid Path Doctor: from local, payload-free evidence, which attempt cost the request its first-content time, where each attempt actually ran, policy violations on observed dispatch, combined gateway quota overruns, fabric correlations, site-to-site network legs, model loads across sites, and whether KV placement evidence is strong enough for a recommendation. ' +
      'Input is a Path Doctor evidence JSON (requests or otlp, kv, fabric, fallback, network and storage sections), or a saved LiteLLM OTel v2 export with preset litellm-v2. Missing evidence comes back as unknown or withheld, never as a pass. Reads files only.',
    input: { type: 'object', required: ['input'], properties: {
      input: str('Path to the evidence JSON (hybrid-tracing/docs/PATH-DOCTOR.md) or, with preset, a LiteLLM OTLP/JSON export'),
      preset: str('Import a native gateway trace', { enum: ['litellm-v2'] }),
      sites: str('With preset: path to a JSON map from destination host[:port] to site name'),
      service: str('With preset: the gateway\'s service.name, if not litellm') } },
    cli: i => opt(opt(opt(['hybrid', 'diagnose', '--input', i.input], '--preset', i.preset), '--sites', i.sites), '--service', i.service).concat('--json') },
  { name: 'hybrid_doctor', title: 'Check a LiteLLM trace export for path evidence', annotations: T,
    description: 'Hybrid Path Doctor preflight on a saved LiteLLM OTel v2 export (OTLP/JSON, message capture off): how many attempts are visible and mapped to sites, which timings are present, the per-request path and diagnosis, and what to capture next. Returns site names, never hostnames, prompts or error messages. Reads files only.',
    input: { type: 'object', required: ['input'], properties: {
      input: str('Path to the LiteLLM OTLP/JSON export (one envelope or an array)'),
      sites: str('Path to a JSON map from destination host[:port] to site name'),
      service: str('The gateway\'s service.name, if not litellm') } },
    cli: i => opt(opt(['hybrid', 'doctor', '--input', i.input], '--sites', i.sites), '--service', i.service).concat('--json') },
  { name: 'hybrid_lint', title: 'Trace conformance and privacy lint', annotations: T,
    description: 'Lints an OTLP/JSON trace export from a hybrid inference stack: resources without service.name or a site, GenAI spans missing required or using deprecated semantic-convention attributes, mixed schemaUrl versions, spans out of clock order across machines, and privacy findings (prompt or completion content captured, values that look like personal data or credentials). Flagged values are masked, never returned. Reads files only.',
    input: { type: 'object', required: ['input'], properties: {
      input: str('Path to the OTLP/JSON export (one request, an array, or JSON lines)'),
      rules: str('Path to a JSON rules file: site_keys, allow_content, pii, secrets, ignore_keys'),
      allowContent: { type: 'boolean', description: 'Do not report captured prompt or completion content' } } },
    cli: i => opt(['hybrid', 'lint', '--input', i.input], '--rules', i.rules).concat(i.allowContent ? ['--allow-content'] : [], '--json') },
  { name: 'hybrid_ttft_timeout', title: 'Replay LiteLLM stream_ttft_timeout on recorded gateway traffic', annotations: WRITES,
    description: 'Before LiteLLM\'s stream_ttft_timeout (v1.114: seconds a streamed attempt may wait for first output before retry or fallback) is turned on or changed, replays one value or a sweep against recorded attempts (a LiteLLM OTel v2 OTLP/JSON export with a sites map, or attempt rows: request, deployment, firstContentMs, elapsedMs, outcome) and reports per deployment the observed first-content p50/p95/p99, the successful streams each value would cut (false cuts that re-send the prompt), the stalls it would end sooner, and the smallest value that cuts no more than max_cut percent; per scenario, client first content before and after (estimated) and errors. ' +
      'With a LiteLLM config it replays the configured values and flags deadlines below a deployment\'s p99, fallback targets that miss their own deadline at the median, deadlines with no fallback and no retries, and fallback chains whose deadlines exceed the request timeout. Attempts without timing are unknown, never fine. patch_out writes a local model_list fragment with the recommended values; nothing is sent to a gateway.',
    input: { type: 'object', required: ['input'], properties: {
      input: str('Path to a LiteLLM OTLP/JSON export, or attempt rows as JSON, JSON lines or CSV'),
      sites: str('Path to a JSON map from destination host[:port] to site name (names OTLP attempts and config api_bases)'),
      service: str('With an OTLP export: the gateway\'s service.name, if not litellm'),
      config: str('Path to the LiteLLM proxy config (YAML or JSON) to replay and check'),
      timeout: num('One value to try for every deployment, seconds'),
      sweep: { type: 'array', items: { type: 'number' }, description: 'Values to try, seconds (default 1, 2, 4, 8, 15, 30, 60)' },
      maxCut: num('Most successful streams a value may cut, percent (default 1)'),
      minSamples: num('Timed successful streams a deployment needs for a recommendation (default 20)'),
      patchOut: str('Write the recommended values as a LiteLLM model_list fragment to this path') } },
    cli: i => opt(opt(opt(opt(opt(opt(opt(opt(['hybrid', 'ttft-timeout', '--input', i.input], '--sites', i.sites), '--service', i.service), '--config', i.config), '--timeout', i.timeout), '--sweep', i.sweep && [].concat(i.sweep).join(',')), '--max-cut', i.maxCut), '--min-samples', i.minSamples), '--patch-out', i.patchOut).concat('--json') },
  { name: 'hybrid_token_limits', title: 'Replay LiteLLM itpm/otpm token limits on recorded gateway traffic', annotations: WRITES,
    description: 'Before LiteLLM\'s separate input and output tokens-per-minute limits (itpm/otpm on a deployment, v1.113) are turned on or changed, replays recorded requests (LiteLLM spend logs, or rows: t, deployment, model, input, cached, output, maxTokens, status) through LiteLLM\'s reservation model: input reserved against itpm, output against otpm from the request\'s max_tokens, else the deployment\'s, else min(max output, a quarter of otpm), settled to real usage when the request ends and refunded on failure. ' +
      'Reports per deployment the busiest window\'s real input and output, the 429s the configured or given limits would cause (ITPM, OTPM, both), how many are reservations only (real usage would fit), the reservation ratio, and the smallest itpm/otpm rejecting at most max_reject percent plus headroom. With a LiteLLM config it also flags tpm set alongside itpm/otpm (ignored), environment references, and a missing enforce_model_rate_limits pre-call check. Rows that match no deployment are listed, never dropped. patch_out writes a local model_list fragment; nothing is sent to a gateway.',
    input: { type: 'object', required: ['input'], properties: {
      input: str('Path to LiteLLM spend logs (JSON) or request rows as JSON, JSON lines or CSV'),
      config: str('Path to the LiteLLM proxy config (YAML or JSON) to replay and check'),
      itpm: num('One input tokens-per-minute limit to try for every deployment'),
      otpm: num('One output tokens-per-minute limit to try for every deployment'),
      maxOutput: num('The model\'s max output tokens when a request sends no max_tokens (default 4096)'),
      reserveFraction: num('NO_MAX_TOKENS_TPM_RESERVATION_FRACTION, 0.01 to 1 (default 0.25)'),
      window: num('Window length in seconds, LITELLM_RATE_LIMIT_WINDOW_SIZE (default 60)'),
      maxReject: num('Most requests a recommended limit may reject, percent (default 0.5)'),
      headroom: num('Headroom added to a recommendation, percent (default 20)'),
      minSamples: num('Requests a deployment needs for a recommendation (default 20)'),
      patchOut: str('Write the recommended limits as a LiteLLM model_list fragment to this path') } },
    cli: i => opt(opt(opt(opt(opt(opt(opt(opt(opt(opt(['hybrid', 'token-limits', '--input', i.input], '--config', i.config), '--itpm', i.itpm), '--otpm', i.otpm), '--max-output', i.maxOutput), '--reserve-fraction', i.reserveFraction), '--window', i.window), '--max-reject', i.maxReject), '--headroom', i.headroom), '--min-samples', i.minSamples), '--patch-out', i.patchOut).concat('--json') },
  // one query layer over the fleetops store (fleetops/docs/QUERY.md): what the store holds, saved questions, any query
  { name: 'fleet_schema', title: 'What the fleet store holds', schema: 'fleetops.query.schema', annotations: T,
    description: 'The datasets in a fleetops store (one per record kind: device, log, placement, serving, flow, memtier, gateway, job, port, request, finding…), each field\'s type and unit and whether it is a window percentile or a cumulative counter, the FOLLOW relations, and what THIS store holds: records, time range, sources and field fill rates. Call it first: a dataset listed as absent cannot answer a question here.',
    input: { type: 'object', required: ['store'], properties: { store: str('fleetops store folder'), dataset: str('Only this dataset') } },
    cli: i => opt(['fleetops', 'query', 'schema', '--store', i.store], '--dataset', i.dataset).concat('--json') },
  { name: 'fleet_saved_query', title: 'Run a saved fleet query', schema: 'fleetops.query.run', annotations: T,
    description: 'Runs a named, parameterized question over the fleetops store: ' + SAVED.map(s => `${s.name} (${s.description.replace(/\.$/, '')}${Object.keys(s.params).length ? `; params: ${Object.entries(s.params).map(([k, p]) => `${k}${p.required ? '' : '?'}`).join(', ')}` : ''})`).join('; ') + '. Prefer these over writing a query.',
    input: { type: 'object', required: ['store', 'name'], properties: { store: str('fleetops store folder'), name: str('The saved query', { enum: SAVED.map(s => s.name) }),
      params: { type: 'object', additionalProperties: { type: ['string', 'number'] }, description: 'Its parameters, e.g. {"node": "gpu-07", "gpu": "3", "since": "6h"}' },
      at: str('Query clock (default: the dataset\'s latest record)'), maxRows: num('Rows at most (default 1000, at most 10000)') } },
    cli: i => opt(opt(['fleetops', 'query', 'run', i.name, '--store', i.store, ...Object.entries(i.params || {}).flatMap(([k, v]) => ['--param', `${k}=${v}`])], '--at', i.at), '--max-rows', i.maxRows).concat('--json') },
  { name: 'fleet_query', title: 'Query the fleet store', annotations: T,
    description: 'Runs one read-only query over the fleetops store. Give query as the JSON tree (schemas/fleetops.query.tree.schema.json: {"from": "log", "stages": [{"since": "24h"}, {"where": {"op": "=", "args": [{"field": "severity"}, {"lit": "hard"}]}}, {"summarize": {"aggs": [{"name": "n", "fn": "count"}], "by": [{"name": "node", "expr": {"field": "node"}}]}}]}) or as text ("FROM log | SINCE 24h | WHERE severity = \'hard\' | SUMMARIZE n = count() BY node"). FOLLOW holder|gpus|node|pool AS b goes from a row to what it names at that row\'s time, with b.certainty. Missing values are unknown, not zero; percentiles are exact; a percentile of a window percentile or a sum of a cumulative counter is refused; after a FOLLOW that fans out, count_distinct the root instead of summing it. explain shows the plan without scanning.',
    input: { type: 'object', required: ['store', 'query'], properties: { store: str('fleetops store folder'),
      query: { type: ['object', 'string'], description: 'The query tree (an object) or its text' },
      at: str('Query clock (default: the dataset\'s latest record)'), maxRows: num('Rows at most (default 1000, at most 10000)'),
      explain: { type: 'boolean', description: 'Show the plan; scan nothing' } } },
    cli: i => opt(opt(['fleetops', 'query', 'run', '--store', i.store, ...(typeof i.query === 'string' ? ['--query', i.query] : ['--tree', JSON.stringify(i.query)])], '--at', i.at), '--max-rows', i.maxRows)
      .concat(i.explain ? ['--explain'] : [], '--json') },
  { name: 'fleet_ask', title: 'Ask the fleet a question in plain English', schema: 'fleetops.query.ask', annotations: T,
    description: 'Answers a plain-English question about the fleet store ("What is the TTFT in EU?", "When did TTFT degrade, and was it concurrency or context length?", "Which pools have the worst TTFT?", "TTFT over time by pool") by turning it into queries in the fleet query language and running them on the same engine as fleet_query. No model, no network: a fixed vocabulary, and names (regions, sites, pools, models, nodes) matched against what the store holds, never guessed. Returns answer (sentences built only from the results), interpretation (what it understood), unknown (words it did not), notes, and runs: each query as text and tree with its result. Read the queries: for anything beyond a simple question, refine one and run it with fleet_query. A window p99 is never averaged into a request percentile; a DRIVERS verdict is correlation, not cause.',
    input: { type: 'object', required: ['store', 'question'], properties: { store: str('fleetops store folder'), question: str('The question, in plain English'),
      at: str('Query clock (default: each dataset\'s latest record)') } },
    cli: i => opt(['fleetops', 'query', 'ask', '--question', i.question, '--store', i.store], '--at', i.at).concat('--json') },
  // the read-only commands without a typed tool of their own (mcp/catalog.mjs lists every command and how it is reached)
  { name: 'run_command', title: 'Run a read-only AIInfraTools command', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Runs one AIInfraTools CLI command that has no typed tool here: imports, demos, data queries, calibration, goodput, tuning recommendations and their verification, rollout and admission checks, power, incidents (read), agentic profiles and sizing, prompt lint, prefix-cache doctor, FleetScope compare and power, live-twin forecasts, enterprise finops. Add --json to args for structured output. ' +
      'Commands that act on infrastructure or people (deploy, inject, send, page, approve, execute, apply) are not reachable. Commands: ' + RUNNABLE.slice().sort().join(', ') + '.',
    input: { type: 'object', required: ['command'], properties: {
      command: str('The command, e.g. "fleetops goodput" or "harness-ledger lint"', { enum: RUNNABLE.slice().sort() }),
      args: { type: 'array', items: { type: 'string' }, description: 'Its arguments, one per item, e.g. ["--store", "fleet-data", "--days", "7", "--json"]' } } },
    cli: i => runArgv(i.command, i.args || []) },
  // aiinfra inference: one typed tool per installed command (mcp/inference.mjs)
  ...inferenceTools(),
];

// nothing reachable from here may act on infrastructure
const FORBIDDEN = /^--(live|apply|allow-live|execute)$|^(approve|execute)$/;

function runCli(argv) {
  const [tool, ...args] = argv;
  if (args.some(a => FORBIDDEN.test(a))) return Promise.reject(new Error('refused: this server never acts on infrastructure'));
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, CLI[tool].file), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (err += d));
    const timer = setTimeout(() => p.kill('SIGKILL'), 5 * 60 * 1000);
    p.on('close', code => { clearTimeout(timer); resolve({ code, out, err }); });
    p.on('error', reject);
  });
}

export async function callTool(name, input = {}) {
  const t = TOOLS.find(x => x.name === name);
  if (!t) throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  // null is as missing as undefined or '' (opt() already drops it from optional flags); else cli() would pass "null"
  for (const r of t.input.required || []) if (input[r] === undefined || input[r] === null || input[r] === '') return { isError: true, content: [{ type: 'text', text: `missing required argument: ${r}` }] };
  let r;
  try { r = await runCli(t.cli(input)); } catch (e) { return { isError: true, content: [{ type: 'text', text: e.message }] }; } // a refused argument, too
  let data = null; try { data = JSON.parse(r.out); } catch { /* not JSON */ }
  if (data && data.error) return { isError: true, content: [{ type: 'text', text: String(data.error) }] };
  if (!data) return { isError: r.code !== 0, content: [{ type: 'text', text: (r.out || r.err || `exit ${r.code}`).trim() }] };
  const res = { content: [{ type: 'text', text: JSON.stringify(data, null, 1) }] };
  if (data && typeof data === 'object' && !Array.isArray(data)) res.structuredContent = data;
  // the sizer exits 1 when nothing meets the targets: a valid answer, not an error
  if (r.code !== 0 && !(t.name === 'size_inference' && r.code === 1)) res.isError = true;
  return res;
}

export function listTools() {
  return TOOLS.map(t => {
    const o = { name: t.name, title: t.title, description: t.description, inputSchema: t.input, annotations: t.annotations };
    const s = t.schema && !t.schemaFor && schema(t.schema); if (s) o.outputSchema = s;
    return o;
  });
}

// JSON-RPC 2.0 (https://www.jsonrpc.org/specification): a request is an object with a string method and, if present,
// an id that is a string, a number or null; params, if present, is an object or an array. A message that is not a
// request is answered Invalid Request (-32600) with id null, and bad params Invalid params (-32602), never thrown: one
// malformed line must not take the server down for every call after it. A response (no method; result or error) is
// ignored, since this server sends no requests. A null params is read as none.
const isRecord = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isId = x => x === null || typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x));
const invalidRequest = { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };

export async function handle(msg) {
  if (isRecord(msg) && msg.method === undefined && ('result' in msg || 'error' in msg)) return null;
  if (!isRecord(msg) || typeof msg.method !== 'string' || ('id' in msg && !isId(msg.id))) return invalidRequest;
  const { id, method } = msg, params = msg.params ?? {};
  const ok = result => ({ jsonrpc: '2.0', id, result }), fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (typeof params !== 'object') return id === undefined ? null : fail(-32602, 'Invalid params: params must be an object');
  if (method === 'initialize') {
    const v = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
    return ok({ protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'aiinfra-tools', title: 'AIInfraTools', version: VERSION },
      instructions: 'GPU fleet and inference tools: size inference, what fits, capacity, fleet simulation, GPU health, GPU-hour ledger, root cause, power, agent economics, and inference optimization for hybrid fleets (inference_*: speculative decoding, KV tiers, LoRA, spillover, residency, cold starts, MIG, carbon-aware batch, failure domains, config drift). run_command reaches the other read-only CLI commands. They read, simulate and plan; any change to infrastructure is approved by a person outside this server.' });
  }
  if (method === 'ping') return ok({});
  if (method === 'tools/list') return ok({ tools: listTools() });
  if (method === 'tools/call') {
    try { return ok(await callTool(params.name, params.arguments || {})); } catch (e) { return fail(e.code || -32603, e.message); }
  }
  if (id === undefined) return null; // a notification (notifications/initialized, cancelled…)
  return fail(-32601, `Method not found: ${method}`);
}

export function serve(input = process.stdin, output = process.stdout) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const write = m => m && output.write(JSON.stringify(m) + '\n');
  // an unexpected error answers that one message (-32603) and leaves the server running
  const answer = m => handle(m).catch(e => (isRecord(m) && m.id !== undefined && isId(m.id) ? { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: e.message } } : null));
  rl.on('line', async line => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    if (Array.isArray(msg)) {
      if (!msg.length) return write(invalidRequest);
      const rs = (await Promise.all(msg.map(answer))).filter(Boolean); if (rs.length) write(rs); return;
    }
    write(await answer(msg));
  });
  return rl;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) serve();
