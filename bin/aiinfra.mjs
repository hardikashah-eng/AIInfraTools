#!/usr/bin/env node
// aiinfra: one entry point for every AIInfraTools command. `aiinfra <tool> [args…]` runs that tool's CLI with the
// same Node.js, so `npx aiinfra-tools sizer --help` works with nothing installed but Node 22+.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOOLS = {
  enterprise: { file: 'bin/enterprise.mjs', what: 'unified GPU/API outcome economics, reconciliation, and historical GPU maintenance screening' },
  sizer: { file: 'inference-sizer/tools/size.mjs', what: 'GPU count, layout and cost for a model at TTFT/TPOT targets' },
  fleetscope: { file: 'fleetscope/tools/fleetscope.mjs', what: 'replay LLM traffic on a modelled hybrid GPU fleet; what-ifs and stress suites' },
  'fleetscope-plan': { file: 'fleetscope/tools/fleetscope-plan.mjs', what: 'capacity plans from FleetScope scenarios' },
  'live-twin': { file: 'fleetscope/tools/live-twin.mjs', what: 'forecast traffic from Prometheus and predict SLO breaches' },
  agentic: { file: 'fleetscope/tools/agentic.mjs', what: 'agentic workload profiles from real agent traces: synthesize sessions, size GPUs (compute and KV working set)' },
  'convert-trace': { file: 'fleetscope/tools/convert-trace.mjs', what: 'convert public traces to FleetScope workloads' },
  'gpu-health': { file: 'gpu-health/tools/gpu-health.mjs', what: 'health checks, utilization and savings, fixes behind an approval queue' },
  ledger: { file: 'gpu-ledger/tools/ledger.mjs', what: 'GPU-hours and cost by org, team and person: useful, idle, lost; FOCUS export' },
  'harness-ledger': { file: 'harness-ledger/tools/harness-ledger.mjs', what: 'where agent harnesses (Claude Code, Codex, OTel, Langfuse) waste tokens, dollars and GPU time' },
  inference: { file: 'inference-ops/tools/inference.mjs', what: 'inference optimization for hybrid fleets: spec decoding, KV tiers, LoRA, spillover, residency, cold starts, MIG, carbon, failure domains, drift' },
  fleetops: { file: 'fleetops/tools/fleetops.mjs', what: 'shared data layer, root-cause analysis, incidents, tuning, power, admission, serving' },
  'workload-profile': { file: 'fleetops/tools/workload-profile.mjs', what: 'profile and synthesize application workloads (agents, chat, RAG…)' },
  hybrid: { file: 'hybrid-tracing/tools/hybrid.mjs', what: 'diagnose hybrid request paths, KV economics, fabric evidence and fallbacks; lint trace exports' },
  'fix-skew': { file: 'hybrid-tracing/tools/fix-skew.mjs', what: 'estimate and remove clock skew from OTLP traces' },
  'skew-corrector': { file: 'hybrid-tracing/tools/skew-corrector.mjs', what: 'run the skew-corrector service' },
  'claude-code-hook': { file: 'harness-ledger/integrations/claude-code/aiinfra-hook.mjs', what: 'Claude Code hook: cache misses and tool-output waste shown in Claude Code (--print-settings)' },
  'claude-code-statusline': { file: 'harness-ledger/integrations/claude-code/aiinfra-statusline.mjs', what: 'Claude Code status line: the session\'s cache hit rate and avoidable spend' },
  mcp: { file: 'mcp/server.mjs', what: 'run every tool as an MCP server over stdio (for Claude, Cursor and other MCP clients)' },
};
TOOLS.report = { file: 'bin/report.mjs', what: 'plan → verify → account on one page: sizer prediction, last shadow verdict, calibration, agent economics' };
TOOLS.scan = { file: 'bin/scan.mjs', what: 'before installing: accelerators of every vendor, Kubernetes, Docker, clouds and local services; which install fits' };
TOOLS.plan = { file: 'bin/plan.mjs', what: 'what aiinfra up would do here, before it does it: steps, workloads, permissions, egress, billing, undo' };
TOOLS.up = { file: 'bin/up.mjs', what: 'the whole stack in one command: Kubernetes (Helm) when kubectl reaches a cluster, else Docker on this machine' };
TOOLS.down = { file: 'bin/down.mjs', what: 'undo aiinfra up: stop what it started (vm, k8s, gcp, aws, azure); data volumes are kept' };
TOOLS.airgap = { file: 'bin/airgap.mjs', what: 'the chart for an air-gapped cluster: image bundle, mirror script, private-registry values, security review sheet' };
TOOLS.preflight = { file: 'bin/preflight.mjs', what: 'before aiinfra up k8s: can this cluster take the chart? permissions, storage, pod security, room, and per GPU vendor: node agent reach and metrics' };
TOOLS.doctor = { file: 'bin/doctor.mjs', what: 'is every signal arriving? GPU metrics, inventory, kernel log, Kubernetes, per GPU node, with fixes' };
TOOLS.demo = { file: 'fleetops/tools/loop-demo.mjs', what: 'the whole loop on a real week of a GPU cluster: observe → diagnose → simulate → approve → optimize → verify' };
TOOLS.review = { file: 'bin/review.mjs', what: 'Hybrid Inference Review: what runs where (on-prem, neocloud, API), cost per token per site, residency findings; text, Markdown or HTML' };
TOOLS['kube-preflight'] = { file: 'bin/kube-preflight.mjs', what: 'before Kubernetes v1.38: removed feature gates and APIs, strict IP/CIDR validation, LimitedSwap, and gang scheduling silently dropped, from the cluster\'s own files' };
// commands that are one tool's subcommand, promoted to the top level: `aiinfra assess …` is `aiinfra harness-ledger assess …`
export const SHORTCUTS = {
  assess: { tool: 'harness-ledger', args: ['assess'], what: 'one report: workload classes and token ratios, prefix-cache doctor, the optimizer per goal' },
  advise: { tool: 'harness-ledger', args: ['advise'], what: 'every change across the stack that moves TTFT, TPOT, cost or GPUs; best combinations; a dry run' },
  suggest: { tool: 'harness-ledger', args: ['suggest'], what: 'the changes worth making, raised once and remembered; to Grafana, Slack, Lark or Langfuse' },
  'prompt-lint': { tool: 'harness-ledger', args: ['lint'], what: 'prompt templates and request bodies that will miss the prefix cache' },
  quality: { tool: 'fleetops', args: ['shadow', 'quality'], what: 'replay real tasks on the baseline and candidate endpoints; block a drop in success rate' },
  query: { tool: 'fleetops', args: ['query'], what: 'one read-only query layer over the fleet store: schema, saved questions, FROM … | FOLLOW holder … queries' },
  logs: { tool: 'fleetops', args: ['logs'], what: 'one log view across kernel, NCCL, NVSentinel, Kubernetes, DCGM and gpu-health, every line tied to its GPU and pod' },
  contract: { tool: 'fleetops', args: ['contract'], what: 'ClusterProof: check a GPU cluster contract (uptime, throughput, bandwidth, stragglers, credits) and explain each term' },
};
const ALIASES = { 'inference-ops': 'inference', 'inference-sizer': 'sizer', 'gpu-ledger': 'ledger', harness: 'harness-ledger', tracing: 'fix-skew', 'hybrid-tracing': 'fix-skew' };
const version = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function help() {
  const w = Math.max(...Object.keys(TOOLS).map(k => k.length));
  return `aiinfra ${version()}: AIInfraTools from one command\n\nUsage: aiinfra <tool> [args…]   (every tool takes --help; most take --json)\n\n` +
    Object.entries(TOOLS).map(([k, t]) => `  ${k.padEnd(w)}  ${t.what}`).join('\n') +
    '\n\nShortcuts:\n' + Object.entries(SHORTCUTS).map(([k, x]) => `  ${k.padEnd(w)}  ${x.what} (${x.tool} ${x.args.join(' ')})`).join('\n') +
    `\n\nAlso: aiinfra version · aiinfra path <tool> (the script's path, for skills and scripts)\nDocs: https://github.com/hardikashah-eng/AIInfraTools\n`;
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { process.stdout.write(help()); return 0; }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') { process.stdout.write(version() + '\n'); return 0; }
  if (cmd === 'path') { const t = TOOLS[ALIASES[rest[0]] || rest[0]]; if (!t) { process.stderr.write(`unknown tool: ${rest[0]}\n`); return 2; } process.stdout.write(path.join(ROOT, t.file) + '\n'); return 0; }
  if (SHORTCUTS[cmd]) return main([SHORTCUTS[cmd].tool, ...SHORTCUTS[cmd].args, ...rest]);
  const t = TOOLS[ALIASES[cmd] || cmd];
  if (!t) { process.stderr.write(`aiinfra: unknown tool "${cmd}"\n\n${help()}`); return 2; }
  const r = spawnSync(process.execPath, [path.join(ROOT, t.file), ...rest], { stdio: 'inherit' });
  if (r.error) { process.stderr.write(`aiinfra: ${r.error.message}\n`); return 1; }
  return r.status === null ? 1 : r.status;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
