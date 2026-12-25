// NVSentinel self-check: is NVSentinel itself working, stage by stage?
//
// NVSentinel turns a GPU fault into an action through a pipeline: health monitors on each node (GPU through DCGM, NIC,
// syslog, CSP) publish health events to the node-local platform connector, which writes them to the datastore and to
// node conditions; fault-quarantine, node-drainer and fault-remediation follow the datastore's change streams, cordon,
// drain and create remediation resources, and the janitor reboots, terminates or resets GPUs. Every component exposes
// Prometheus metrics about its own work (docs/observability/metrics-reference). When a stage loses events (a monitor
// that cannot reach the platform connector, writes dropped at a deadline, a change stream that fell behind or gave up
// reopening, a remediation action nothing supports), the GPU fault is still there, but nothing acts on it, and
// `nvsentinel-coverage` (which nodes are watched) still says the node is watched.
//
// This reads /metrics scrapes of the NVSentinel components (Prometheus text; one or many files, or a federate dump),
// optionally an earlier scrape of the same sources (--before) so counters become increases over the window, and says
// per stage whether events are lost, late or refused, worst first, one action each. Read-only.

export const SOURCE = 'https://docs.nvidia.com/nvsentinel/observability/metrics-reference';
// the stages from detection to action, and the metric prefixes that show a stage was scraped
export const STAGES = [
  { id: 'detect', what: 'health monitors (GPU through DCGM, NIC, syslog, CSP) publish health events', prefixes: ['nvsentinel_health_events_publisher_', 'dcgm_', 'health_events_insertion_', 'health_events_direct_publish_', 'nic_health_monitor_', 'syslog_health_monitor_', 'csp_health_monitor_', 'metadata_collector_'] },
  { id: 'ingest', what: 'the platform connector stores events and writes node conditions', prefixes: ['k8s_platform_connector_', 'platform_connector_', 'grpc_sink_platform_connector_', 'nvsentinel_platform_connector_'] },
  { id: 'follow', what: 'consumers follow the datastore\'s change streams', prefixes: ['change_stream_', 'datastore_connected'] },
  { id: 'act', what: 'fault-quarantine cordons, node-drainer drains, fault-remediation and the janitor remediate', prefixes: ['fault_quarantine_', 'node_drainer_', 'fault_remediation_', 'janitor_', 'gpu_reset_'] },
];
export const DEFAULTS = { lagS: 900, stallS: 600 };
const RANK = { critical: 0, high: 1, warning: 2, note: 3 };
const SEVERITIES = Object.keys(RANK);

// ---- Prometheus text ---------------------------------------------------------------------------------------------
const unescape = s => s.replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c));
export function parseExposition(text, source = '') {
  const out = [];
  for (const raw of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || l[0] === '#') continue;
    const m = /^([a-zA-Z_:][\w:]*)(\{((?:[^}"]|"(?:[^"\\]|\\.)*")*)\})?\s+(\S+)(?:\s+(-?\d+))?$/.exec(l);
    if (!m) continue;
    const labels = {};
    if (m[3]) for (const x of m[3].matchAll(/([a-zA-Z_]\w*)\s*=\s*"((?:[^"\\]|\\.)*)"/g)) labels[x[1]] = unescape(x[2]);
    const v = m[4] === '+Inf' ? Infinity : m[4] === '-Inf' ? -Infinity : Number(m[4]);
    if (Number.isNaN(v)) continue;
    out.push({ name: m[1], labels, value: v, source });
  }
  return out;
}

// a series is its name and labels; a scrape of one pod carries no pod label, so its file stands in for it
const where = s => s.labels.pod || s.labels.instance || s.source;
const keyOf = s => `${s.name}{${Object.entries(s.labels).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join(',')}}@${s.labels.pod || s.labels.instance ? '' : s.source}`;

// counters as increases: with an earlier scrape, the increase since (a reset counts from zero); without, the total since
// each process started
export function increases(after, before = null) {
  if (!before) return { samples: after, window: false };
  const prev = new Map(before.map(s => [keyOf(s), s.value]));
  return { samples: after.map(s => { const p = prev.get(keyOf(s)); return { ...s, value: p === undefined || s.value < p ? s.value : s.value - p }; }), window: true };
}

// ---- the check ---------------------------------------------------------------------------------------------------
const pick = (samples, name, test = () => true) => samples.filter(s => s.name === name && test(s.labels));
const sum = list => list.reduce((a, s) => a + (Number.isFinite(s.value) ? s.value : 0), 0);
const n = v => (Number.isInteger(v) ? String(v) : String(Math.round(v * 10) / 10));
const dur = s => (s >= 86400 ? `${n(s / 86400)} d` : s >= 3600 ? `${n(s / 3600)} h` : s >= 60 ? `${n(s / 60)} min` : `${n(s)} s`);
const by = (list, label) => { const m = new Map(); for (const s of list) { const k = s.labels[label] ?? '(none)'; m.set(k, (m.get(k) || 0) + s.value); } return [...m].filter(([, v]) => v > 0); };
const join = pairs => pairs.map(([k, v]) => `${k} ${n(v)}`).join(', ');

export function selfcheck({ after, before = null }, { at, lagS = DEFAULTS.lagS, stallS = DEFAULTS.stallS } = {}) {
  if (!after.length) throw new Error('no samples in the scrapes given');
  for (const [k, v] of Object.entries({ lagS, stallS })) if (!Number.isFinite(v) || v <= 0) throw new Error(`${k === 'lagS' ? '--lag' : '--stall'} must be a positive duration`);
  const now = Number.isFinite(at) ? at : Date.now() / 1000;
  const { samples: inc, window } = increases(after, before);
  const gauge = (name, test) => pick(after, name, test);
  const counter = (name, test) => pick(inc, name, test).filter(s => s.value > 0);
  const span = window ? 'over the window' : 'since the process started';
  const findings = [];
  const add = (severity, stage, id, component, message, action, evidence) => findings.push({ severity, stage, id, component, message, action, evidence, source: SOURCE });

  // detect: monitors that cannot hand events to the platform connector, or whose DCGM calls hang
  // a monitor's publisher counters, per monitor and pod (or scrape file)
  const perMonitor = list => { const m = new Map(); for (const s of list) { const k = `${s.labels.monitor ?? '(none)'} (${where(s)})`; if (!m.has(k)) m.set(k, []); m.get(k).push(s); } return [...m]; };
  for (const [m, list] of perMonitor(counter('nvsentinel_health_events_publisher_skipped_pc_unavailable_total'))) add('high', 'detect', 'publisher-no-connector', m, `${n(sum(list))} health event send(s) skipped ${span}: the node-local platform connector socket was missing, so these events never reached the datastore.`, 'Check the platform connector DaemonSet on this node (it must be Running wherever a monitor is).', 'nvsentinel_health_events_publisher_skipped_pc_unavailable_total');
  for (const [m, list] of perMonitor(counter('nvsentinel_health_events_publisher_dropped_total', l => l.reason !== 'withdrawn'))) add('high', 'detect', 'publisher-dropped', m, `${n(sum(list))} health event(s) dropped ${span} (${join(by(list, 'reason'))}).`, 'Look at this monitor\'s logs for the rejections, and at the platform connector it sends to.', 'nvsentinel_health_events_publisher_dropped_total');
  for (const [m, list] of perMonitor(counter('nvsentinel_health_events_publisher_sends_error_total'))) add('warning', 'detect', 'publisher-send-errors', m, `${n(sum(list))} health event send(s) failed after retries ${span} (gRPC ${join(by(list, 'code'))}).`, 'Check the platform connector\'s health and its request outcomes on the same node.', 'nvsentinel_health_events_publisher_sends_error_total');
  const gpmLost = [...counter('health_events_insertion_skipped_pc_unavailable_total'), ...counter('health_events_insertion_to_uds_error_total'), ...counter('health_events_direct_publish_dropped_total')];
  for (const [w, v] of by(gpmLost.map(s => ({ ...s, labels: { ...s.labels, at: where(s) } })), 'at')) add('high', 'detect', 'gpu-monitor-events-lost', w, `The GPU health monitor lost ${n(v)} health event(s) ${span} before the platform connector (${[...new Set(gpmLost.filter(s => where(s) === w).map(s => s.name))].join(', ')}).`, 'Check the platform connector socket on this node; until it is fixed, GPU faults found here are not acted on.', 'health_events_insertion_* / health_events_direct_publish_dropped_total');
  const hangs = counter('dcgm_probe_hangs_total');
  for (const [w, v] of by(hangs.map(s => ({ ...s, labels: { ...s.labels, at: where(s) } })), 'at')) add('high', 'detect', 'dcgm-probe-hangs', w, `DCGM calls exceeded the GPU health monitor's watchdog ${n(v)} time(s) ${span} (${join(by(hangs.filter(s => where(s) === w), 'operation_name'))}): while DCGM hangs, health watches do not run.`, 'Check nv-hostengine on this node (restart it, or the DCGM pod) and look for the GPU or driver fault behind the hang.', 'dcgm_probe_hangs_total');
  const dcgmErr = counter('dcgm_api_failures_total');
  if (dcgmErr.length) add('warning', 'detect', 'dcgm-api-failures', [...new Set(dcgmErr.map(where))].join(', '), `${n(sum(dcgmErr))} DCGM API call(s) failed ${span} (${join(by(dcgmErr, 'error_name'))}).`, 'Check that DCGM matches the driver and that nv-hostengine is reachable.', 'dcgm_api_failures_total');
  const cb = counter('callback_failures_total');
  if (cb.length) add('warning', 'detect', 'monitor-callback-failures', [...new Set(cb.map(where))].join(', '), `${n(sum(cb))} health monitor callback(s) failed ${span} (${join(by(cb, 'func_name'))}).`, 'Look at the GPU health monitor logs for the failing callback.', 'callback_failures_total');
  const mdStall = gauge('metadata_collector_collection_completed_timestamp_seconds');
  for (const s of mdStall) {
    const start = gauge('process_start_time_seconds').find(p => where(p) === where(s));
    if (s.value === 0 && start && now - start.value > stallS) add('high', 'detect', 'metadata-collection-stalled', where(s), `GPU metadata collection has not completed in the ${dur(now - start.value)} since the collector started: events from this node cannot be tied to its GPUs and pods.`, 'Restart the metadata collector on this node and check its access to NVML.', 'metadata_collector_collection_completed_timestamp_seconds == 0');
    else if (s.value === 0 && !start) add('note', 'detect', 'metadata-collection-running', where(s), 'GPU metadata collection has not completed (or is running now); the scrape has no process_start_time_seconds to tell a stall from a start.', 'Scrape again in a few minutes.', 'metadata_collector_collection_completed_timestamp_seconds == 0');
  }
  for (const s of gauge('metadata_collector_pod_mapper_consecutive_failures').filter(x => x.value > 0)) add('warning', 'detect', 'pod-mapper-failing', where(s), `The pod-device mapper failed its last ${n(s.value)} poll cycle(s) in a row: GPU events from this node are not tied to the pods using the GPUs, and the container exits at --pod-mapper-max-consecutive-failures.`, 'Check the collector\'s access to the kubelet pod-resources socket.', 'metadata_collector_pod_mapper_consecutive_failures');
  for (const s of gauge('nic_health_monitor_poll_cycle_last_completed_timestamp_seconds').filter(x => x.value > 0 && now - x.value > stallS)) add('high', 'detect', 'nic-monitor-stalled', `${s.labels.node || where(s)} (${s.labels.category || '?'})`, `The NIC health monitor's last ${s.labels.category || ''} poll cycle completed ${dur(now - s.value)} ago (stall threshold ${dur(stallS)}): NIC faults on this node are not being found.`, 'Restart the NIC health monitor on this node and look for what blocks its polls.', 'time() - nic_health_monitor_poll_cycle_last_completed_timestamp_seconds');
  const blips = counter('nic_health_monitor_port_state_blips_total');
  if (blips.length) add('warning', 'detect', 'nic-port-blips', [...new Set(blips.map(s => s.labels.node || where(s)))].join(', '), `NIC ports went unhealthy and recovered inside the port-state hold-down ${n(sum(blips))} time(s) ${span} (${join(by(blips.map(s => ({ ...s, labels: { ...s.labels, port: `${s.labels.device || '?'}/${s.labels.port || '?'}` } })), 'port'))}): these flaps never became health events.`, 'Look at these ports\' links and cables; a port that keeps flapping hurts collectives before it ever fails.', 'nic_health_monitor_port_state_blips_total');
  const nicErr = counter('nic_health_monitor_state_check_errors_total');
  if (nicErr.length) add('warning', 'detect', 'nic-state-check-errors', [...new Set(nicErr.map(s => s.labels.node || where(s)))].join(', '), `${n(sum(nicErr))} NIC state check(s) failed ${span}.`, 'Check the NIC health monitor\'s access to the devices on these nodes.', 'nic_health_monitor_state_check_errors_total');
  const csp = counter('csp_health_monitor_csp_api_errors_total');
  if (csp.length) add('warning', 'detect', 'csp-api-errors', join(by(csp, 'csp')), `The CSP health monitor's calls to the cloud provider failed ${n(sum(csp))} time(s) ${span} (${join(by(csp, 'error_type'))}): scheduled maintenance can arrive unannounced.`, 'Check the monitor\'s cloud credentials and API quota.', 'csp_health_monitor_csp_api_errors_total');

  // ingest: the platform connector dropped writes, refused senders or deployments
  const dw = counter('k8s_platform_connector_dropped_writes_total');
  const dwUnhealthy = dw.filter(s => s.labels.is_healthy === 'false');
  if (dwUnhealthy.length) add('critical', 'ingest', 'dropped-unhealthy-writes', [...new Set(dwUnhealthy.map(where))].join(', '), `${n(sum(dwUnhealthy))} Kubernetes write(s) for unhealthy events were dropped ${span} (${join(by(dwUnhealthy, 'reason'))}): node conditions and events for these faults were never written.`, 'Check the platform connector\'s API server access and rate limits; replay the faults from the datastore if the nodes are still faulty.', 'k8s_platform_connector_dropped_writes_total{is_healthy="false"}');
  const dwOther = dw.filter(s => s.labels.is_healthy !== 'false');
  if (dwOther.length) add('warning', 'ingest', 'dropped-writes', [...new Set(dwOther.map(where))].join(', '), `${n(sum(dwOther))} other Kubernetes write(s) were dropped ${span} (${join(by(dwOther, 'reason'))}).`, 'Check the platform connector\'s API server access and rate limits.', 'k8s_platform_connector_dropped_writes_total');
  const cond = counter('k8s_platform_connector_node_condition_update_total', l => l.status === 'failed');
  if (cond.length) add('warning', 'ingest', 'node-condition-failures', [...new Set(cond.map(where))].join(', '), `${n(sum(cond))} node condition update(s) failed ${span}.`, 'Check the platform connector\'s RBAC on nodes/status.', 'k8s_platform_connector_node_condition_update_total{status="failed"}');
  const NO_VERDICT = new Set(['validator_unavailable', 'validator_timeout', 'validator_error']);
  const viol = counter('platform_connector_auth_violations_total');
  const refused = viol.filter(s => !NO_VERDICT.has(s.labels.reason)), noVerdict = viol.filter(s => NO_VERDICT.has(s.labels.reason));
  if (refused.length) add('high', 'ingest', 'sender-refused', [...new Set(refused.map(where))].join(', '), `The platform connector refused ${n(sum(refused))} sender(s) ${span} (${join(by(refused, 'reason'))}): their health events were not stored.`, 'Check the service account tokens the monitors present and that they are bound to their node.', 'platform_connector_auth_violations_total');
  if (noVerdict.length) add('warning', 'ingest', 'auth-no-verdict', [...new Set(noVerdict.map(where))].join(', '), `The platform connector could not get a token verdict ${n(sum(noVerdict))} time(s) ${span} (${join(by(noVerdict, 'reason'))}).`, 'Check the token review path to the API server.', 'platform_connector_auth_violations_total{reason=~"validator_.*"}');
  const refusals = counter('platform_connector_deployment_refusals_total');
  if (refusals.length) add('warning', 'ingest', 'deployment-refusals', [...new Set(refusals.map(where))].join(', '), `The deployment connector refused ${n(sum(refusals))} event(s) ${span} (${join(by(refusals, 'reason'))}).`, 'An index_unverified refusal means the datastore\'s idempotency index is missing; create it as the release notes say.', 'platform_connector_deployment_refusals_total');

  // follow: change streams behind, unknown, or out of reopen budget; datastore never connected
  for (const s of counter('change_stream_reopens_total', l => l.result === 'exhausted')) add('critical', 'follow', 'change-stream-exhausted', s.labels.client || where(s), `The change stream used up its reopen budget ${n(s.value)} time(s) ${span}: the consumer is expected to exit, and stops acting on new events until it restarts.`, 'Check the datastore\'s health and the consumer\'s restarts; a consumer in a crash loop acts on nothing.', `change_stream_reopens_total{client="${s.labels.client || ''}",result="exhausted"}`);
  for (const s of counter('change_stream_reopens_total', l => l.result === 'failure')) add('warning', 'follow', 'change-stream-reopen-failures', s.labels.client || where(s), `${n(s.value)} change stream reopen attempt(s) failed ${span}.`, 'Check the datastore\'s health and network path.', `change_stream_reopens_total{client="${s.labels.client || ''}",result="failure"}`);
  for (const s of gauge('change_stream_lag_seconds').filter(x => x.value > lagS)) add('high', 'follow', 'change-stream-behind', s.labels.client || where(s), `${s.labels.client || 'A consumer'} last knew it was caught up ${dur(s.value)} ago (threshold ${dur(lagS)}): faults are cordoned, drained or remediated that late.`, 'Check the consumer\'s CPU, the datastore\'s load and the backlog; the reference\'s alert fires after 10 min above 900 s.', 'change_stream_lag_seconds');
  for (const s of gauge('change_stream_lag_known').filter(x => x.value === 0)) add('warning', 'follow', 'change-stream-lag-unknown', s.labels.client || where(s), `${s.labels.client || 'A consumer'} cannot compute its change stream lag yet: whether it is caught up is unknown.`, 'If this lasts more than 10 minutes, the consumer never caught up since it started: check its logs.', 'change_stream_lag_known == 0');
  for (const s of gauge('datastore_connected').filter(x => x.value === 0)) add('high', 'follow', 'datastore-not-connected', where(s), 'This consumer has not connected to the datastore: it follows no events.', 'Check the datastore credentials and network policy for this component.', 'datastore_connected == 0');
  const rtr = counter('change_stream_resume_token_recoveries_total');
  if (rtr.length) add('warning', 'follow', 'resume-token-recovered', join(by(rtr, 'client')), `A stale or invalid resume token was deleted and the stream restarted from now ${n(sum(rtr))} time(s) ${span}: events written while it was down may have been skipped.`, 'Compare the datastore\'s health events for that period with what was cordoned.', 'change_stream_resume_token_recoveries_total');

  // act: the breaker, backlogs, drains that wait, remediation that cannot happen
  for (const s of gauge('fault_quarantine_breaker_state').filter(x => x.value === 1 && /open|trip/i.test(x.labels.state || ''))) add('critical', 'act', 'breaker-open', where(s), `fault-quarantine's circuit breaker is ${s.labels.state}: new faults are not cordoned.`, 'See why so many nodes were cordoned at once (fault_quarantine_breaker_utilization); reset the breaker once the cause is understood.', `fault_quarantine_breaker_state{state="${s.labels.state}"}`);
  for (const s of gauge('fault_quarantine_event_backlog_count').filter(x => x.value > 0)) add('warning', 'act', 'quarantine-backlog', where(s), `fault-quarantine has ${n(s.value)} event(s) waiting.`, 'Check fault-quarantine\'s processing errors and the API server\'s latency.', 'fault_quarantine_event_backlog_count');
  const qErr = counter('fault_quarantine_processing_errors_total');
  if (qErr.length) add('warning', 'act', 'quarantine-errors', [...new Set(qErr.map(where))].join(', '), `fault-quarantine failed to process ${n(sum(qErr))} event(s) ${span} (${join(by(qErr, 'error_type'))}).`, 'Look at fault-quarantine\'s logs for these errors.', 'fault_quarantine_processing_errors_total');
  const waiting = gauge('node_drainer_waiting_for_timeout').filter(x => x.value === 1);
  if (waiting.length) add('warning', 'act', 'drain-waiting', waiting.map(s => s.labels.node || where(s)).join(', '), `${waiting.length} drain(s) are waiting for their timeout before pods are force-deleted: the faulty GPU stays in use until then.`, 'Check which pods block the drain (PodDisruptionBudgets, finalizers).', 'node_drainer_waiting_for_timeout == 1');
  const dErr = counter('node_drainer_processing_errors_total');
  if (dErr.length) add('warning', 'act', 'drain-errors', [...new Set(dErr.map(s => s.labels.node || where(s)))].join(', '), `node-drainer failed ${n(sum(dErr))} time(s) ${span} (${join(by(dErr, 'error_type'))}).`, 'Look at node-drainer\'s logs for these nodes.', 'node_drainer_processing_errors_total');
  const unsup = counter('fault_remediation_unsupported_actions_total');
  if (unsup.length) add('high', 'act', 'remediation-unsupported', [...new Set(unsup.map(s => s.labels.node_name || where(s)))].join(', '), `${n(sum(unsup))} fault(s) recommended an action fault-remediation does not support ${span} (${join(by(unsup, 'action'))}): they are quarantined but never remediated.`, 'Handle these actions by hand, or configure a remediation for them.', 'fault_remediation_unsupported_actions_total');
  const rErr = counter('fault_remediation_processing_errors_total');
  if (rErr.length) add('warning', 'act', 'remediation-errors', [...new Set(rErr.map(s => s.labels.node_name || where(s)))].join(', '), `fault-remediation failed ${n(sum(rErr))} time(s) ${span} (${join(by(rErr, 'error_type'))}).`, 'Look at fault-remediation\'s logs for these nodes.', 'fault_remediation_processing_errors_total');
  const jFail = counter('janitor_actions_count', l => l.status === 'failed');
  if (jFail.length) add('high', 'act', 'janitor-failed', [...new Set(jFail.map(s => s.labels.node || where(s)))].join(', '), `${n(sum(jFail))} janitor action(s) failed ${span} (${join(by(jFail, 'action_type'))}): these nodes were not rebooted or terminated as planned.`, 'Check the janitor\'s cloud or BMC access for these nodes and finish the action by hand.', 'janitor_actions_count{status="failed"}');
  const reset = counter('gpu_reset_failure_reasons_total');
  if (reset.length) add('warning', 'act', 'gpu-reset-failures', [...new Set(reset.map(s => s.labels.node || where(s)))].join(', '), `${n(sum(reset))} GPU reset(s) failed ${span} (${join(by(reset, 'reason'))}).`, 'Reboot these nodes instead, and check what holds the GPU open.', 'gpu_reset_failure_reasons_total');
  const exp = counter('health_events_exporter_events_published_total', l => l.status === 'failure');
  if (exp.length) add('warning', 'act', 'exporter-failures', [...new Set(exp.map(where))].join(', '), `${n(sum(exp))} health event(s) failed to reach the external sink ${span}: dashboards and tickets built on it miss them.`, 'Check the event exporter\'s sink and its token refresh.', 'health_events_exporter_events_published_total{status="failure"}');

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || STAGES.findIndex(s => s.id === a.stage) - STAGES.findIndex(s => s.id === b.stage));
  const counts = Object.fromEntries(SEVERITIES.map(s => [s, findings.filter(f => f.severity === s).length]));
  const names = new Set(after.map(s => s.name));
  const stages = STAGES.map(st => {
    const scraped = [...names].some(nm => st.prefixes.some(p => nm.startsWith(p)));
    const f = findings.filter(x => x.stage === st.id);
    const worst = f.length ? f[0].severity : null;
    return { stage: st.id, what: st.what, scraped, status: !scraped ? 'not_scraped' : worst === 'critical' || worst === 'high' ? 'losing' : worst === 'warning' ? 'degraded' : 'ok', findings: f.length };
  });
  const flags = gauge('nvsentinel_feature_flag_enabled').map(s => ({ service: s.labels.service ?? null, flag: s.labels.flag ?? null, enabled: s.value === 1 }));
  const breaker = gauge('fault_quarantine_breaker_utilization')[0];
  return {
    kind: 'fleetops.nvsentinel-selfcheck', version: 1, at: now, window: window ? 'before-after' : 'since-start',
    verdict: counts.critical ? 'losing_events' : counts.high ? 'degraded' : counts.warning ? 'warnings' : 'healthy',
    counts, stages,
    sources: [...new Set(after.map(s => s.source))].map(src => ({ source: src, samples: after.filter(s => s.source === src).length, before: before ? before.filter(s => s.source === src).length : null })),
    breakerUtilization: breaker ? breaker.value : null,
    featureFlags: flags,
    thresholds: { lagS, stallS },
    findings,
    scope: `NVSentinel's own metrics (${SOURCE}) as scraped: a stage with no metrics is not_scraped, not ok. ${window ? 'Counters are increases between the two scrapes.' : 'Without --before, counters are totals since each process started: an old, fixed problem still shows.'} GPU faults themselves are not judged here (see fleetops nvsentinel-coverage for which nodes are watched).`,
  };
}
