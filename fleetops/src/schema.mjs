// Record kinds in the shared data layer. Every record has `t` (epoch seconds) and a `source` saying where it came from.
// The formats reuse what the tools already read, so exporting to a tool is a projection, not a translation:
//   device     one accelerator at one moment: gpu-health's normalized sample (node, gpu, vendor, kind, sku, tensor, sm, dram,
//              memUsedGB, tempC, powerW, eccSbeTotal, …, faults)
//   inventory  a node and what it holds: { node, site?, vendor, kind, sku, devices, deviceMemGB? }
//   placement  a job on devices: { job, class?, owner?, namespace?, start, end?, devices: [{ node, gpu }] | gpuCount + node }
//              from the Kubernetes watcher also: created, scheduled, queueS (created → scheduled), podPhase, exitCode, reason,
//              endApprox (the end was worked out, not seen). Start and end are two records, read as one (lifecycle.mjs)
//   queue      an accelerator pod that no node could take: { job, pod, namespace?, gpuCount?, since, reason, msg?, end?, outcome?: scheduled|deleted }
//   job        how a job ended: { job, status: ok|failed|killed|cancelled|timeout, cause: device|app|infra|unknown, start?, end?, devices?, gpus? }
//   serving    a serving pool over a window: { pool, model?, gpu?, windowS, rate, islMean, oslMean, ttftP50, ttftP99, tpotP50, tpotP99,
//              kvUsage?, running?, queued?, preemptions?, cachedShare? (prompt tokens the engine served from its prefix cache) }
//   flow       one llm-d / Inference Gateway flow-control priority band in a pool over a window: { pool, priority, windowS?, arrivals,
//              dispatched, shed, capacityRejected, ttlEvicted, noEndpoints, cancelled, byOutcome, tenants? { fairnessId: { arrivals,
//              dispatched, shed } }, queued?, waitP50?, waitP99?, saturation? }   (src/adapters/flow.mjs)
//   gateway    an LLM gateway's model over a window (LiteLLM): { gateway, model, windowS, rate, failRate?, islMean?, oslMean?,
//              cachedShare?, spend?, ttftP50?, ttftP99?, latencyP50?, latencyP99?, prefixBreaks?, prefixBrokenTokens? }
//   request    one inference request: { pool?, isl, osl, cached?, ttft?, e2e? }   (FleetScope trace rows)
//   change     something that changed: { kind: deploy|driver|firmware|config|scale|model|policy, target, summary, from?, to?, by?, id? }
//   health     a device state change: { key, node, gpu, from, to, why, faultClass? }   (gpu-health events)
//   benchmark  a measured run at a known load: { system, gpu, gpus, model, scenario, qps, tokPerS, ttftP50, ttftP99, tpotP50, tpotP99, islMean?, oslMean? }
//   log        one meaningful log line: { node, gpu?, pci?, job?, rank?, code, class, severity: hard|soft|ignore|info, msg }
//              (kernel: XID, AER, NVLink, AMD RAS, MCE, IB link, NFS/Lustre, OOM; app: NCCL/PyTorch; Kubernetes events)
//   topology   an edge: { kind: nvlink|pcie|ib|rack|row|pdu|site, from, to, … }  (node/gpuN, switch:NAME, rack:NAME, …)
//   injection  a fault injected on a test cluster (the label): { id, fault, expect (rule id | null), nodes, pool?, from, to, applied, reverted }
//   span       one OpenTelemetry span: { traceId, spanId, parentSpanId?, name, durS, service?, node?, attrs }
//   step       one rank's training step: { job, rank, node, gpu?, step, durS, commS?, dataS?, computeS?, ckptS?, mfu? }
//   request records from traces add: traceId, replica, node, ttft, e2e, stages { router, queue, prefill, decode }
//   incident_event  one step in an incident's life: { id, event: opened|acknowledged|mitigated|resolved|reopened|assigned|severity|note|paged, by, … }
//   sdc_check  a silent-data-corruption check on one device: { check: canary|replay|param-checksum|nan, node, gpu?, job?, step?, rank?,
//              group? (replicas that must agree), value?, expected?, ok? }   (see src/sdc.mjs)
//   step records may add loss, gradNorm (the rank's local gradient norm) and n (steps covered, for every-N-steps logs)
//   collective one NCCL operation (NCCL Inspector): { op, job?, node, rank?, gpu?, comm, nranks, sn?, bytes?, msgSize?, execS, busbw, algobw? }
//   port       a switch or NIC port's counters (totals): { switch, port, symbolErrors?, linkRecovery?, linkDowned?, rcvErrors?, xmitDiscards?,
//              fecUncorrected?, xmitWait?, pfcPause?, ecnMarked?, cnpSent?, outOfBuffer?, rxBytes?, txBytes?,
//              EFA: rxDrops?, rdmaErrors?, unresponsiveRemote?, retransPkts?, retransTimeouts?, impairedConns?, efa? }   (src/adapters/fabric.mjs)
//   storage    I/O against one storage target over a window: { target, op: read|write|meta, node?, job?, ops?, bytes?, latMs?, windowS? }
//   quota      how full a file system, or one project's, user's or group's share of it, is at t: { fs, scope: project|user|group|filesystem,
//              id?, owner?, node?, bytesUsed?, bytesLimit?, filesUsed?, filesLimit? }   (src/adapters/storage.mjs)
//   inventory records may carry versions: { driver, cuda, vbios, inforom, firmware, kernel, os, runtime, kubelet, image }
//   check      a node check before admission (tools/admit-node.sh): { node, check: dcgm-diag|rvs-diag|nccl-allreduce|burn-in|pcie|gpu-count, ok?, value?, unit?, detail? }
//   admission  a node's admission verdict: { node, verdict: admit|reject|incomplete, failed, missing, by? }
//   rollout    a step of a version rollout: { id, event: applied|verified|rolled-back|halted, stage, field, version, nodes }
//   suggestion a change worth making, from aiinfra suggest: { id, change, status: open|accepted|dismissed|snoozed, layer, title,
//              goal, effect, saves, risk, confidence, command, sessions }   (the latest per id is current: /api/suggestions)
//   metric     one value of a named metric of one component (a service, a pod, a container) at t: { component, metric, value }
//              (RCAEval's per-service metrics, logs and traces rollups; any Prometheus-style series through data import custom)
//   finding    one finding from a diagnostic command's --json output (fleetops data import findings; src/query/findings.mjs):
//              { command, severity: critical|high|warning|note, entity: { type, id }, title, action?, evidence: [...] }
//   metric     one series of one component (a service, pod or host) at t: { component, name, family?, value }; families
//              (cpu, memory, disk-io, disk-space, jvm-heap, jvm-cpu, network, latency, errors, traffic) say what fault a
//              change in it shows; src/localize.mjs ranks components on them (OpenRCA: src/adapters/openrca.mjs)
// Later PRs add calibration, drift, incident and optimization records.

export const KINDS = {
  device: ['node', 'gpu'],
  inventory: ['node'],
  placement: ['job'],
  queue: ['job', 'pod'],
  job: ['job', 'status'],
  serving: ['pool'],
  gateway: ['gateway', 'model'],
  flow: ['pool', 'priority'],
  request: ['isl', 'osl'],
  change: ['kind', 'target'],
  health: ['key', 'to'],
  benchmark: ['gpu', 'gpus', 'model'],
  calibration: ['target'],
  drift: ['target'],
  incident: ['id'],
  optimization: ['id'],
  log: ['node', 'code', 'class'],
  topology: ['kind', 'from', 'to'],
  injection: ['fault', 'id'],
  span: ['traceId', 'spanId', 'name'],
  step: ['job', 'rank', 'step'],
  incident_event: ['id', 'event'],
  collective: ['op'],
  kernel: ['profile', 'level', 'name'],
  sdc_check: ['check', 'node'],
  port: ['switch', 'port'],
  storage: ['target'],
  quota: ['fs', 'scope'],
  memtier: ['server', 'tier'],
  check: ['node', 'check'],
  admission: ['node', 'verdict'],
  rollout: ['id', 'event'],
  suggestion: ['id', 'change', 'status'],
  prediction: ['id', 'event'],
  finding: ['command', 'severity'],
  metric: ['component', 'metric'],
};

export const KERNEL_LEVELS = new Set(['timeline', 'category', 'op', 'kernel', 'roofline', 'collective']);
export const JOB_STATUS = new Set(['ok', 'failed', 'killed', 'cancelled', 'timeout', 'retried']);
export const MEM_TIERS = new Set(['dram', 'cxl', 'ssd', 'dfs', 'remote']);
export const CAUSES = new Set(['device', 'app', 'infra', 'unknown']);
export const LOG_CLASSES = new Set(['ecc', 'bus', 'link', 'firmware', 'pcie', 'network', 'storage', 'host-memory', 'cpu', 'node', 'app', 'info']);
export const SEVERITIES = new Set(['hard', 'soft', 'ignore', 'info']);
export const FINDING_SEVERITIES = new Set(['critical', 'high', 'warning', 'note']);
// tune: a recommendation from fleetops tune, recorded as applied (it can be the cause of what follows, like any change)
export const CHANGE_KINDS = new Set(['deploy', 'driver', 'firmware', 'config', 'scale', 'model', 'policy', 'hardware', 'tune', 'other']);

// Problems with one record, or [] when it is fine.
export function validate(kind, r) {
  const req = KINDS[kind];
  if (!req) return [`unknown kind "${kind}"`];
  const out = [];
  if (!r || typeof r !== 'object') return ['not an object'];
  if (typeof r.t !== 'number' || !Number.isFinite(r.t)) out.push('t must be epoch seconds');
  for (const f of req) if (r[f] == null || r[f] === '') out.push(`${f} is required`);
  if (kind === 'job' && r.status && !JOB_STATUS.has(r.status)) out.push(`status "${r.status}" is not one of ${[...JOB_STATUS].join(', ')}`);
  if (kind === 'job' && r.cause && !CAUSES.has(r.cause)) out.push(`cause "${r.cause}" is not one of ${[...CAUSES].join(', ')}`);
  if (kind === 'kernel' && !KERNEL_LEVELS.has(r.level)) out.push(`level "${r.level}" is not one of ${[...KERNEL_LEVELS].join(', ')}`);
  if (kind === 'change' && r.kind && !CHANGE_KINDS.has(r.kind)) out.push(`change kind "${r.kind}" is not one of ${[...CHANGE_KINDS].join(', ')}`);
  if (kind === 'log' && r.class && !LOG_CLASSES.has(r.class)) out.push(`log class "${r.class}" is not one of ${[...LOG_CLASSES].join(', ')}`);
  if (kind === 'memtier' && r.tier && !MEM_TIERS.has(r.tier)) out.push(`tier "${r.tier}" is not one of ${[...MEM_TIERS].join(', ')}`);
  if (kind === 'finding' && r.severity && !FINDING_SEVERITIES.has(r.severity)) out.push(`severity "${r.severity}" is not one of ${[...FINDING_SEVERITIES].join(', ')}`);
  if (kind === 'log' && r.severity && !SEVERITIES.has(r.severity)) out.push(`severity "${r.severity}" is not one of ${[...SEVERITIES].join(', ')}`);
  return out;
}
