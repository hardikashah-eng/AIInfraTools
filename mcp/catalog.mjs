// Every CLI command, and how it is reached over MCP: a typed tool (by name), `run_command` (the guarded generic tool
// for the read-only commands without a typed tool of their own), or excluded with the reason. The coverage test
// reads every tool's --help and fails on a command that is not in this list, so a new command has to be classed.
//
// Excluded: anything that acts on infrastructure or on people (deploys, injects faults, sends to Slack or a pager,
// approves, executes, records a person's decision), long-running servers and hooks, and token management.

const RUN = 'run_command';
const ex = reason => ({ excluded: reason });
const ACTS = ex('acts on infrastructure or on people; a person runs it');
const DECIDES = ex('records or carries out a person\'s decision (--by NAME); a person runs it');
const SERVER = ex('a long-running server or loop, not a call');
const MAINT = ex('store maintenance (rewrites or drops data); an operator runs it');

export const CATALOG = {
  // fleetops
  'fleetops data import': RUN, 'fleetops data repair-receipt': RUN, 'fleetops data summary': RUN, 'fleetops data query': RUN, 'fleetops data node': RUN, 'fleetops data requests': RUN, 'fleetops data export': RUN,
  'fleetops data rollup': MAINT, 'fleetops data compact': MAINT,
  'fleetops data migrate': RUN, // the plan only: --apply (the one way it writes) is refused by RUN_FORBIDDEN
  'fleetops send': ex('sends the store to another fleetops server'), 'fleetops serve': SERVER, 'fleetops cluster-watcher': SERVER, 'fleetops token create': ex('creates credentials'), 'fleetops token list': ex('lists credentials'),
  'fleetops procure aws-blocks': RUN, 'fleetops procure gcp-calendar': RUN, 'fleetops demo': RUN, 'fleetops evidence': RUN, 'fleetops dra': RUN, 'fleetops dra-health': RUN, 'fleetops dra-pools': RUN, 'fleetops disagg': RUN, 'fleetops nvsentinel-coverage': RUN,
  'fleetops recovery': RUN, // LeaderWorkerSet and Dynamo objects as kubectl writes them; reads files, never annotates
  'fleetops calibrate benchmarks': RUN, 'fleetops calibrate serving': RUN, 'fleetops calibrate drift': RUN, 'fleetops calibrate apply': RUN,
  'fleetops rca detect': 'rca_detect', 'fleetops logs': RUN, 'fleetops rca diagnose': 'rca_diagnose', 'fleetops rca eval': RUN, 'fleetops rca bench': RUN,
  'fleetops rca localize': RUN, // which component changed, from metric records (read-only)
  'fleetops nvsentinel-selfcheck': RUN, // NVSentinel components' /metrics scrapes as files; reads only
  'fleetops incidents open': ex('opens incidents people are asked to act on'), 'fleetops incidents list': RUN, 'fleetops incidents show': RUN, 'fleetops incidents timeline': RUN, 'fleetops incidents postmortem': RUN,
  'fleetops incidents ack|mitigate|resolve|reopen|assign|severity|note': DECIDES, 'fleetops incidents page': ex('pages people'),
  'fleetops pull': RUN, 'fleetops qos': RUN, 'fleetops availability': RUN, 'fleetops backtest': RUN, 'fleetops gameday': ex('injects faults'), 'fleetops goodput': RUN, 'fleetops qualify': RUN,
  'fleetops tune': RUN, 'fleetops tune apply': DECIDES, 'fleetops tune verify': RUN, 'fleetops tune list': RUN, 'fleetops tune holdout': RUN,
  'fleetops tenant-report': RUN, // per-tenant SLA and goodput pages from the store; writes only --out
  'fleetops power report': 'power_report', 'fleetops power jobs': RUN, 'fleetops whatif': RUN, 'fleetops whatif verify': RUN, 'fleetops power predict': RUN, 'fleetops power fit': RUN, 'fleetops power plan': 'power_plan', 'fleetops power verify': RUN, 'fleetops power demo': RUN,
  'fleetops optimize candidates': RUN, 'fleetops optimize plan': RUN, 'fleetops optimize advance': ACTS, 'fleetops optimize verify': RUN,
  'fleetops admit pending': RUN, 'fleetops admit check': RUN, 'fleetops admit apply': ACTS,
  'fleetops query schema': 'fleet_schema', 'fleetops query run': 'fleet_query', 'fleetops query ask': 'fleet_ask', 'fleetops query saved': RUN, 'fleetops query snapshot': RUN, 'fleetops query demo': RUN, 'fleetops query ui': SERVER,
  'fleetops rollout plan': RUN, 'fleetops impact': RUN, 'fleetops memtier': RUN, 'fleetops rollout advance': ACTS, 'fleetops rollout check': RUN, 'fleetops rollout status': RUN, 'fleetops rollout demo': RUN,
  'fleetops contract validate': RUN, 'fleetops contract explain': RUN, // ClusterProof contract files: read one file, no store, write nothing
  'fleetops shadow plan': RUN, 'fleetops shadow replay': ex('sends traffic to live endpoints'), 'fleetops shadow answers': ex('sends prompts to live endpoints'), 'fleetops shadow quality': ex('sends tasks to live endpoints'),
  'fleetops shadow compare': 'shadow_verdict', 'fleetops shadow baseline': RUN, 'fleetops shadow watch': RUN, 'fleetops shadow demo': RUN, 'fleetops shadow prom': 'shadow_verdict', 'fleetops shadow serve': SERVER,
  'fleetops shadow canary': ex('starts, advances or approves a canary; its status is canary_status'),
  'fleetops serving models': RUN, 'fleetops serving gpus': RUN, 'fleetops serving fit': 'what_fits', 'fleetops serving capacity': 'model_capacity', 'fleetops serving deploy': ACTS, 'fleetops serving delete': ACTS,
  'fleetops sdc': RUN, 'fleetops kernels': RUN, 'fleetops agent': SERVER, 'fleetops agent status': RUN, 'fleetops agent log': RUN, 'fleetops agent pause': DECIDES, 'fleetops agent resume': DECIDES, 'fleetops agent approve': DECIDES, 'fleetops agent reject': DECIDES,
  'fleetops inject list': RUN, 'fleetops inject': ex('injects faults'),
  'fleetops proof verify': RUN, // ClusterProof evidence bundle: reads it, writes nothing
  'fleetops proof add': ex('appends a record to an evidence bundle that others rely on; a person or a pipeline runs it'),
  // gpu-health
  'gpu-health demo': RUN, 'gpu-health analyze': 'gpu_health_analyze', 'gpu-health actions list': RUN, 'gpu-health actions approve': DECIDES, 'gpu-health actions reject': DECIDES, 'gpu-health actions execute': ACTS,
  'gpu-health audit': RUN, 'gpu-health report': RUN, 'gpu-health receipt': RUN, 'gpu-health flakiness': RUN, 'gpu-health metrics-lint': RUN, 'gpu-health collectors': RUN, 'gpu-health fabric': RUN, 'gpu-health amd-operator': RUN, 'gpu-health accept': RUN, 'gpu-health serve': SERVER, 'gpu-health watch': SERVER,
  // harness-ledger
  'harness-ledger scan': RUN, 'harness-ledger report': 'harness_waste', 'harness-ledger import': RUN, 'harness-ledger outcomes': RUN, 'harness-ledger economics': 'agent_economics', 'harness-ledger assess': 'workload_assess',
  'harness-ledger profile': RUN, 'harness-ledger doctor': RUN, 'harness-ledger advise': 'optimize_metric', 'harness-ledger suggest': 'list_suggestions', 'harness-ledger lint': RUN, 'harness-ledger mooncake': RUN, 'harness-ledger demo': RUN, 'harness-ledger formats': RUN,
  // gpu-ledger
  'ledger import k8s': RUN, 'ledger import slurm': RUN, 'ledger import opencost': RUN, 'ledger import csv': RUN, 'ledger import aws-cur': RUN, 'ledger import gcp-billing': RUN, 'ledger import focus': RUN, 'ledger import acme': RUN, 'ledger import maas': RUN, 'ledger import philly': RUN,
  'ledger report': 'ledger_report', 'ledger insights': 'ledger_insights', 'ledger showback': RUN, 'ledger focus': RUN, 'ledger focus-reconcile': RUN, 'ledger focus-tokens': RUN, 'ledger rates': RUN, 'ledger demo': RUN,
  // fleetscope and its tools
  'fleetscope templates': 'fleetscope_templates', 'fleetscope template': RUN, 'fleetscope run': 'fleetscope_run', 'fleetscope ask': 'fleetscope_ask', 'fleetscope compare': RUN, 'fleetscope calibrate': RUN, 'fleetscope examples': RUN, 'fleetscope power': RUN, 'fleetscope vendors': RUN,
  'agentic fit': RUN, 'agentic synth': RUN, 'agentic stats': RUN, 'agentic size': RUN, 'agentic validate': RUN,
  'hybrid diagnose': 'hybrid_diagnose', 'hybrid doctor': 'hybrid_doctor', 'hybrid lint': 'hybrid_lint', 'hybrid ttft-timeout': 'hybrid_ttft_timeout', 'hybrid token-limits': 'hybrid_token_limits', 'hybrid dynamo': RUN,
  'enterprise finops': RUN, 'enterprise maintenance': RUN,
  'hybrid cache-scope': RUN, // replays recorded LiteLLM logs under per-key and per-team exact cache scope; reads files only
  'hybrid aiperf-receipt': ex('local-only processing of benchmark exports and an offered-arrival ledger'),
  'hybrid retry-amplification': ex('synthetic onboarding exercise, not an operational diagnostic'),
  'hybrid demo': ex('interactive onboarding with synthetic evidence, not an operational diagnostic'),
  'hybrid bedrock-quota': RUN, // CloudWatch GetMetricData results as files; --emit-queries writes a local query file only
  'hybrid foundry-ptu': RUN, // Azure Monitor metric responses and the deployment list as files; no Azure call
  'workload-profile list': RUN, 'workload-profile synth': RUN, 'workload-profile inspect': RUN,
  // single-command tools
  preflight: RUN,
  'kube-preflight': RUN, // reads manifests and configs; no cluster call
  review: RUN, // reads a review file, runs the sizer and inference residency; writes only --out
  sizer: 'size_inference', 'live-twin': RUN, 'convert-trace': RUN, 'fix-skew': 'fix_trace_skew', 'fleetscope-plan': RUN, report: 'infra_report',
  demo: ex('the guided loop: it stops for a person\'s approval'), up: ex('installs the stack on a cluster or machine; a person runs it'), down: ex('removes the stack from a cluster or machine; a person runs it'), plan: RUN, doctor: RUN, scan: RUN, airgap: RUN, 'skew-corrector': SERVER, 'claude-code-hook': ex('a Claude Code hook, run by Claude Code'), 'claude-code-statusline': ex('a Claude Code status line, run by Claude Code'), mcp: ex('this server'),
  // inference: one typed tool per command (mcp/inference.mjs)
  inference: ex('each command has its own typed tool: inference_*'),
};

// commands run_command may start, longest first so "fleetops tune verify" wins over "fleetops tune"
export const RUNNABLE = Object.keys(CATALOG).filter(k => CATALOG[k] === RUN).sort((a, b) => b.length - a.length || a.localeCompare(b));

// flags no command may get through run_command, on top of the server's --live/--apply/approve/execute refusal:
// ones that record, send or reach people, even when the command itself is read-only by default
// --llm…: run_command never sends a question to a model endpoint (fleet_ask stays rules-only; agents are models)
export const RUN_FORBIDDEN = /^--(record|slack|lark|webhook|langfuse|kubectl|execute|allow-live|live|apply|llm|llm-[a-z-]+)(=|$)/;

// "fleetops tune verify" + args → argv for the CLI, or an error
export function runArgv(command, args = []) {
  const c = String(command || '').trim().replace(/\s+/g, ' ');
  if (!RUNNABLE.includes(c)) throw new Error(`not a command run_command may start: "${c}" (see the tool's description for the list)`);
  const a = [].concat(args).map(String);
  const bad = a.find(x => RUN_FORBIDDEN.test(x));
  if (bad) throw new Error(`refused: ${bad} records, sends or acts; run it yourself outside this server`);
  return c.split(' ').concat(a);
}
