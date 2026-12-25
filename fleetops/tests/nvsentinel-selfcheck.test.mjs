// fleetops nvsentinel-selfcheck: whether NVSentinel's own pipeline loses events. The example scrapes
// (examples/nvsentinel-selfcheck) are synthetic, written from NVSentinel's metrics reference; the cases below change
// one thing at a time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseExposition, increases, selfcheck, STAGES, DEFAULTS, SOURCE } from '../src/nvsentinel-selfcheck.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const EX = path.join(here, '..', 'examples', 'nvsentinel-selfcheck');
const files = side => fs.readdirSync(path.join(EX, side)).sort().map(f => path.join(EX, side, f));
const load = side => files(side).flatMap(f => parseExposition(fs.readFileSync(f, 'utf8'), path.basename(f)));
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nvs-selfcheck-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const AT = Date.parse('2026-12-24T12:00:00Z') / 1000;
const check = (text, opts = {}, before = null) => selfcheck({ after: parseExposition(text, 'p.prom'), before: before === null ? null : parseExposition(before, 'p.prom') }, { at: AT, ...opts });
const ids = r => r.findings.map(f => f.id).sort();
const find = (r, id) => r.findings.find(f => f.id === id);

test('exposition: labels with escapes and commas, timestamps, special values, comments, a byte order mark', () => {
  const s = parseExposition('\uFEFF# HELP x y\n# TYPE x counter\nx{a="1,2",b="q\\"uote\\\\",c="line\\nbreak"} 3 1766577600000\ny +Inf\nz NaN\nw -Inf\nbad line here\nv{} 2\n', 'f');
  assert.deepEqual(s.map(x => [x.name, x.value]), [['x', 3], ['y', Infinity], ['w', -Infinity], ['v', 2]], 'NaN and unparseable lines are skipped');
  assert.deepEqual(s[0].labels, { a: '1,2', b: 'q"uote\\', c: 'line\nbreak' });
  assert.equal(s[0].source, 'f');
});

test('increases: per series and source; a reset counts from zero; pods and instances are their own source', () => {
  const b = [...parseExposition('c{r="a"} 5\nc{r="b"} 9\n', 'one.prom'), ...parseExposition('c{r="a"} 1\n', 'two.prom')];
  const a = [...parseExposition('c{r="a"} 8\nc{r="b"} 2\nc{r="new"} 4\n', 'one.prom'), ...parseExposition('c{r="a"} 6\n', 'two.prom')];
  assert.deepEqual(increases(a, b).samples.map(s => s.value), [3, 2, 4, 5]);
  assert.equal(increases(a, null).window, false);
  const fed = increases(parseExposition('c{pod="p1"} 10\n', 'after.txt'), parseExposition('c{pod="p1"} 4\n', 'before.txt'));
  assert.equal(fed.samples[0].value, 6, 'a federate dump matches by pod label, not by file name');
});

test('the example: two critical and five high findings, every stage losing events', () => {
  const r = selfcheck({ after: load('after'), before: load('before') }, { at: AT });
  assert.equal(r.kind, 'fleetops.nvsentinel-selfcheck');
  assert.equal(r.verdict, 'losing_events');
  assert.equal(r.window, 'before-after');
  assert.deepEqual(r.counts, { critical: 2, high: 5, warning: 3, note: 0 });
  assert.deepEqual(r.findings.slice(0, 2).map(f => f.id), ['dropped-unhealthy-writes', 'change-stream-exhausted']);
  assert.deepEqual(r.stages.map(s => [s.stage, s.status]), [['detect', 'losing'], ['ingest', 'losing'], ['follow', 'losing'], ['act', 'losing']]);
  assert.match(find(r, 'dropped-unhealthy-writes').message, /^2 Kubernetes write/, 'the shutdown drops of healthy events did not grow');
  assert.equal(find(r, 'publisher-no-connector').component, 'gpu-health-monitor (gpu-health-monitor-gpu-b07.prom)');
  assert.equal(find(r, 'nic-monitor-stalled').component, 'gpu-c04 (counter)', 'the state poll is 10 s old: fine');
  assert.equal(find(r, 'change-stream-behind').component, 'node-drainer');
  assert.equal(r.findings.some(f => f.id === 'drain-errors'), false, 'an error counter that did not grow over the window');
  assert.equal(find(r, 'drain-waiting').component, 'gpu-a03');
  assert.equal(r.breakerUtilization, 0.042);
  assert.equal(r.sources.length, 7);
  assert.ok(r.findings.every(f => f.source === SOURCE && f.action && f.evidence));
  // without the earlier scrape, totals since start: the old drain error and the older drops show too
  const since = selfcheck({ after: load('after') }, { at: AT });
  assert.equal(since.window, 'since-start');
  assert.ok(since.findings.some(f => f.id === 'drain-errors'));
  assert.match(find(since, 'dropped-unhealthy-writes').message, /^3 Kubernetes write/);
  assert.match(since.scope, /totals since each process started/);
});

test('detect: dropped and failed sends, the GPU monitor\'s lost events, DCGM, metadata, NIC, CSP', () => {
  const r = check(`nvsentinel_health_events_publisher_dropped_total{monitor="syslog-health-monitor",reason="retry_window_exhausted"} 2
nvsentinel_health_events_publisher_dropped_total{monitor="syslog-health-monitor",reason="withdrawn"} 9
nvsentinel_health_events_publisher_sends_error_total{monitor="nic-health-monitor",code="Unavailable"} 3
health_events_insertion_to_uds_error_total 1
health_events_direct_publish_dropped_total{reason="full"} 2
dcgm_api_failures_total{error_name="DCGM_ST_TIMEOUT"} 4
callback_failures_total{class_name="x",func_name="on_health"} 1
metadata_collector_pod_mapper_consecutive_failures 3
nic_health_monitor_state_check_errors_total{node="n1",check="c",device="d",port="1"} 1
csp_health_monitor_csp_api_errors_total{csp="gcp",error_type="quota"} 5
`);
  assert.deepEqual(ids(r), ['csp-api-errors', 'dcgm-api-failures', 'gpu-monitor-events-lost', 'monitor-callback-failures', 'nic-state-check-errors', 'pod-mapper-failing', 'publisher-dropped', 'publisher-send-errors']);
  assert.match(find(r, 'publisher-dropped').message, /^2 health event\(s\) dropped since the process started \(retry_window_exhausted 2\)/, 'withdrawn events are not drops');
  assert.match(find(r, 'gpu-monitor-events-lost').message, /lost 3 health event/);
  assert.equal(find(r, 'csp-api-errors').component, 'gcp 5');
  assert.equal(check('nvsentinel_health_events_publisher_dropped_total{monitor="m",reason="withdrawn"} 9\n').findings.length, 0);
  // the metadata collector: zero completion with a known start is a stall after --stall; without a start, a note
  const md = t => check(`metadata_collector_collection_completed_timestamp_seconds 0\n${t}`);
  assert.equal(md(`process_start_time_seconds ${AT - 3600}\n`).findings[0].id, 'metadata-collection-stalled');
  assert.equal(md(`process_start_time_seconds ${AT - 60}\n`).findings.length, 0, 'started a minute ago');
  assert.equal(md('').findings[0].severity, 'note');
  assert.equal(check(`nic_health_monitor_poll_cycle_last_completed_timestamp_seconds{node="n",category="state"} ${AT - 400}\n`, { stallS: 300 }).findings[0].id, 'nic-monitor-stalled');
  assert.equal(check(`nic_health_monitor_poll_cycle_last_completed_timestamp_seconds{node="n",category="state"} ${AT - 400}\n`).findings.length, 0, 'within the default stall');
  assert.equal(check('nic_health_monitor_poll_cycle_last_completed_timestamp_seconds{node="n",category="state"} 0\n').findings.length, 0, 'never completed is not a stall reading');
});

test('ingest: refused senders and no-verdict reasons, node conditions, deployment refusals, healthy drops', () => {
  const r = check(`platform_connector_auth_violations_total{reason="node_mismatch"} 2
platform_connector_auth_violations_total{reason="validator_timeout"} 5
k8s_platform_connector_node_condition_update_total{status="failed"} 3
k8s_platform_connector_node_condition_update_total{status="success"} 30
platform_connector_deployment_refusals_total{reason="index_unverified"} 1
k8s_platform_connector_dropped_writes_total{operation="node_event",reason="shutdown",is_healthy="true"} 4
`);
  assert.deepEqual(ids(r), ['auth-no-verdict', 'deployment-refusals', 'dropped-writes', 'node-condition-failures', 'sender-refused']);
  assert.equal(find(r, 'sender-refused').severity, 'high');
  assert.equal(find(r, 'auth-no-verdict').severity, 'warning');
  assert.equal(find(r, 'dropped-writes').severity, 'warning', 'healthy events dropped at shutdown are not lost faults');
  assert.equal(r.verdict, 'degraded');
});

test('follow: lag over the threshold, lag unknown, never connected, resume tokens', () => {
  const r = check('change_stream_lag_seconds{client="a"} 1000\nchange_stream_lag_seconds{client="b"} 100\nchange_stream_lag_known{client="c"} 0\ndatastore_connected 0\nchange_stream_resume_token_recoveries_total{client="a",phase="open"} 1\n');
  assert.deepEqual(ids(r), ['change-stream-behind', 'change-stream-lag-unknown', 'datastore-not-connected', 'resume-token-recovered']);
  assert.equal(find(r, 'change-stream-behind').component, 'a');
  assert.equal(check('change_stream_lag_seconds{client="a"} 1000\n', { lagS: 1800 }).findings.length, 0, '--lag');
  assert.equal(DEFAULTS.lagS, 900, 'the reference\'s ChangeStreamConsumerBehind threshold');
});

test('act: the breaker, backlog, remediation and janitor failures, GPU resets, the exporter', () => {
  const r = check(`fault_quarantine_breaker_state{state="TRIPPED"} 1
fault_quarantine_breaker_state{state="CLOSED"} 0
fault_quarantine_event_backlog_count 12
fault_quarantine_processing_errors_total{error_type="api"} 2
fault_remediation_processing_errors_total{error_type="cr",node_name="n2"} 1
janitor_actions_count{action_type="reboot",status="failed",node="n3"} 1
janitor_actions_count{action_type="reboot",status="succeeded",node="n4"} 6
gpu_reset_failure_reasons_total{node="n5",reason="busy"} 2
health_events_exporter_events_published_total{status="failure"} 3
health_events_exporter_events_published_total{status="success"} 300
`);
  assert.deepEqual(ids(r), ['breaker-open', 'exporter-failures', 'gpu-reset-failures', 'janitor-failed', 'quarantine-backlog', 'quarantine-errors', 'remediation-errors']);
  assert.equal(r.findings[0].id, 'breaker-open');
  assert.equal(find(r, 'janitor-failed').component, 'n3');
  assert.equal(check('fault_quarantine_breaker_state{state="CLOSED"} 1\n').findings.length, 0);
});

test('stages: not scraped is not ok; feature flags; an empty or clean scrape', () => {
  const r = check('change_stream_lag_seconds{client="a"} 1\nnvsentinel_feature_flag_enabled{service="fault-quarantine",flag="circuitBreaker"} 1\n');
  assert.deepEqual(r.stages.map(s => s.status), ['not_scraped', 'not_scraped', 'ok', 'not_scraped']);
  assert.deepEqual(r.featureFlags, [{ service: 'fault-quarantine', flag: 'circuitBreaker', enabled: true }]);
  assert.equal(r.verdict, 'healthy');
  assert.equal(STAGES.length, 4);
  assert.throws(() => selfcheck({ after: [] }), /no samples/);
  assert.throws(() => check('x 1\n', { lagS: 0 }), /--lag/);
});

test('CLI: text, --json, --before, --fail, usage errors', () => {
  const before = files('before').join(',');
  const text = run(['nvsentinel-selfcheck', ...files('after'), '--before', before, '--at', '2026-12-24T12:00:00Z']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^NVSentinel self-check at 2026-12-24T12:00:00Z: losing_events \(2 critical, 5 high, 3 warning, 0 note\), counters over the window/);
  assert.match(text.stdout, /CRITICAL ingest\/dropped-unhealthy-writes/);
  const json = JSON.parse(run(['nvsentinel-selfcheck', ...files('after'), '--before', before, '--at', '2026-12-24T12:00:00Z', '--json']).stdout);
  assert.equal(json.nvsentinelSelfcheck.counts.critical, 2);
  assert.equal(run(['nvsentinel-selfcheck', ...files('after'), '--at', '2026-12-24T12:00:00Z', '--fail']).status, 3);
  assert.equal(run(['nvsentinel-selfcheck', write('ok.prom', 'change_stream_lag_seconds{client="a"} 1\n'), '--fail']).status, 0);
  for (const [args, re, code] of [[[], /nvsentinel-selfcheck SCRAPE/, 2], [[write('e.prom', '# nothing\n')], /no Prometheus samples/, 1], [[path.join(dir, 'missing.prom')], /no such file/, 1],
    [[files('after')[0], '--lag', 'soon'], /--lag takes a duration/, 2], [[files('after')[0], '--stall'], /--stall takes a duration/, 2], [[files('after')[0], '--before'], /--before takes/, 2], [[files('after')[0], '--at', 'yesterday-ish'], /--at takes a time/, 2]]) {
    const r = run(['nvsentinel-selfcheck', ...args]);
    assert.equal(r.status, code, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re);
  }
});
