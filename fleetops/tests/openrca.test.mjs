// OpenRCA import, the component localizer and OpenRCA-style scoring. Fixtures are synthetic, in OpenRCA's exact
// column layout (its README states no terms for redistributing the telemetry).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as O from '../src/adapters/openrca.mjs';
import * as L from '../src/localize.mjs';
import { MemStore } from '../src/memstore.mjs';
import { diagnose, evaluate } from '../src/rca.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'openrca-'));

// A seeded random walk, so the series look like telemetry and the tests repeat.
const rng = (seed => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)(7);
const T0 = 1614787200; // 2021-03-04 00:00 UTC
const W = T0 + 5 * 86400 + 6 * 3600; // the incident window: 30 minutes on day 5

// Five days of per-minute series on three hosts. Tomcat01's CPU steps up at W + 12 min; MG01's disk reads burst every
// two hours all week (its normal), and once in the window; Redis01's network counters wander.
function fleet({ step = true } = {}) {
  const recs = [];
  for (let t = T0; t < W + 1800; t += 60) {
    const cpu = (c, base) => recs.push({ t, component: c, metric: 'OSLinux-CPU_CPU_CPUCpuUtil', family: 'cpu', value: base + 3 * rng() });
    cpu('Tomcat01', step && t >= W + 720 ? 95 : 20); cpu('MG01', 30); cpu('Redis01', 25);
    const burst = (t - T0) % 7200 < 300 || (t >= W + 300 && t < W + 600);
    recs.push({ t, component: 'MG01', metric: 'OSLinux-OSLinux_LOCALDISK_LOCALDISK-sda_DSKRead', family: 'disk-io', value: burst ? 900 + 50 * rng() : 5 * rng() });
    recs.push({ t, component: 'Redis01', metric: 'OSLinux-OSLinux_NETWORK_ens160_NETPacketsIn', family: 'network', value: 1000 + 100 * rng() });
    recs.push({ t, component: 'Tomcat01', metric: 'span.count', family: 'traffic', value: t >= W + 900 ? 1 : 500 });
  }
  return recs;
}

test('CSV: quoted commas, doubled quotes, newlines in a field, CRLF, and fields split across chunks', () => {
  assert.deepEqual([...O.csvRows(['a,b\n1,"x, ""y""\nz"\n2,', 'q\n'])], [{ a: '1', b: 'x, "y"\nz' }, { a: '2', b: 'q' }]);
  assert.deepEqual([...O.csvRows(['a,b\r\n1,"x', '""y"\r\n'])], [{ a: '1', b: 'x"y' }]);
  assert.deepEqual([...O.csvRows(['a,b\n1,"x"', '"y"\n2,3'])], [{ a: '1', b: 'x"y' }, { a: '2', b: '3' }]);
  assert.deepEqual([...O.csvRows(['a,b\n\n1,2'])], [{ a: '1', b: '2' }]);
  assert.deepEqual([...O.csvRows([''])], []);
});

test('KPI names map to the fault they show; the rest are left out', () => {
  const cases = {
    'JVM-Operating System_7778_JVM_JVM_CPULoad': 'jvm-cpu', 'JVM-Memory_7778_JVM_Memory_HeapMemoryUsed': 'jvm-heap', 'Tomcat-MEMORY_7777-MEMORY_JVMMemoryUsedPercent': 'jvm-heap',
    'OSLinux-CPU_CPU_CPUCpuUtil': 'cpu', 'Container-DOCKER_CONTAINER_ab--x_CpuPercent': 'cpu', 'OSLinux-OSLinux_MEMORY_MEMORY_MEMUsedMemPerc': 'memory',
    'OSLinux-OSLinux_LOCALDISK_LOCALDISK-sdb_DSKRead': 'disk-io', 'OSLinux-OSLinux_FILESYSTEM_-tomcat_FSCapacity': 'disk-space',
    'OSLinux-OSLinux_NETWORK_ens160_NETPacketsOut': 'network', 'OSLinux-OSLinux_NETWORK_NETWORK_TCP-FIN-WAIT': 'network',
    'Mysql-MySQL_3306_Com Select': null, 'OSLinux-CPU_CPU-3_SingleCpuUtil': null, 'redis-Redis_6379_redis server': null,
  };
  for (const [k, f] of Object.entries(cases)) assert.equal(O.familyOf(k), f, k);
  assert.ok(O.ERROR_LINE.test('java.lang.OutOfMemoryError: Java heap space'));
  assert.ok(!O.ERROR_LINE.test('GET /index.html 200'));
});

test('import: raw telemetry and the per-minute rollups become metric records by component, series and minute', () => {
  const d = tmp(), day = path.join(d, 'Bank', 'telemetry', '2021_03_04');
  for (const s of ['metric', 'trace', 'log']) fs.mkdirSync(path.join(day, s), { recursive: true });
  fs.writeFileSync(path.join(day, 'metric', 'metric_container.csv'), 'timestamp,cmdb_id,kpi_name,value\n1614787200,Tomcat01,OSLinux-CPU_CPU_CPUCpuUtil,12.5\n1614787230,Tomcat01,Mysql-MySQL_3306_Com Select,4\n1614787260,Tomcat01,OSLinux-CPU_CPU_CPUCpuUtil,\n');
  fs.writeFileSync(path.join(day, 'metric', 'metric_app.csv'), 'timestamp,rr,sr,cnt,mrt,tc\n1614787260,100.0,99.5,171,240.33,ServiceTest9\n');
  fs.writeFileSync(path.join(day, 'trace', 'trace_span.csv'), 'timestamp,cmdb_id,parent_id,span_id,trace_id,duration\n' + Array.from({ length: 20 }, (_, i) => `${1614787200000 + i * 1000},IG01,p,s${i},t${i},${i + 1}\n`).join(''));
  fs.writeFileSync(path.join(day, 'log', 'log_service.csv'), 'log_id,timestamp,cmdb_id,log_name,value\na,1614787205,Tomcat01,catalina,"SEVERE: java.lang.OutOfMemoryError, heap\n\tat x"\nb,1614787210,Tomcat01,catalina,started fine\n');
  fs.writeFileSync(path.join(d, 'Bank', 'record.csv'), 'level,component,timestamp,datetime,reason\n');
  fs.writeFileSync(path.join(d, 'Bank', 'notes.csv'), 'something,else\n1,2\n');
  const r1 = fs.mkdirSync(path.join(d, 'roll'), { recursive: true }) || path.join(d, 'roll');
  fs.writeFileSync(path.join(r1, 'trace_per_minute.csv'), 'minute,cmdb_id,spans,duration_p50_p95_p99,duration_max\n1614787200,MG01,30,"[1.0, 9.5, 12.0]",13\n');
  fs.writeFileSync(path.join(r1, 'log_per_minute.csv'), 'minute,cmdb_id,log_name,lines,error_lines\n1614787200,apache01,gc,10,2\n1614787200,apache01,catalina,5,1\n');
  const got = [], seen = O.importTelemetry(d, rs => got.push(...rs), { batch: 2 });
  assert.deepEqual(seen, { app: 1, kpi: 1, logs: 1, spans: 1, 'span-rollup': 1, 'log-rollup': 1 });
  const by = (c, n) => got.filter(r => r.component === c && r.metric === n);
  assert.deepEqual(by('Tomcat01', 'OSLinux-CPU_CPU_CPUCpuUtil').map(r => [r.t, r.family, r.value]), [[1614787200, 'cpu', 12.5]]);
  assert.equal(got.filter(r => r.metric.startsWith('Mysql')).length, 0, 'non-fault KPIs are left out by default');
  assert.deepEqual(by('ServiceTest9', 'app.successRate').map(r => r.value), [99.5]);
  assert.equal(by('IG01', 'span.count')[0].value, 20);
  assert.equal(by('IG01', 'span.p95Ms')[0].value, 19.05);
  assert.deepEqual(by('Tomcat01', 'log.errorLines').map(r => r.value), [1]);
  assert.equal(by('Tomcat01', 'log.lines')[0].value, 2);
  assert.equal(by('MG01', 'span.p95Ms')[0].value, 9.5);
  assert.deepEqual(by('apache01', 'log.errorLines').map(r => r.value), [3]);
  assert.ok(got.every(r => r.t % 60 === 0 && r.source === 'openrca'));
  const all = []; O.importTelemetry(path.join(day, 'metric', 'metric_container.csv'), rs => all.push(...rs), { all: true });
  assert.equal(all.find(r => r.metric.startsWith('Mysql')).family, 'other');
  assert.equal(O.kindOf(path.join(d, 'Bank', 'notes.csv')), null);
});

test('labels: windows from the instructions in local time, one or two failures, the baseline in its own order', () => {
  const rec = 'level,component,timestamp,datetime,reason\npod,Mysql02,1614841020.0,2021-03-04 14:57:00,high memory usage\npod,MG01,1615104480.0,2021-03-07 16:08:00,high CPU usage\npod,Tomcat04,1615105500.0,2021-03-07 16:25:00,network latency\n';
  const qry = 'task_index,instruction,scoring_points\n'
    + 'task_1,"On March 4, 2021, within the time range of 14:30 to 15:00, a single failure was detected.","The only root cause occurrence time is within 1 minutes (i.e., <=1min) of 2021-03-04 14:57:00\n"\n'
    + 'task_6,"Within the time range of March 7, 2021, from 16:00 to 16:30, there were two failures.","The 1-th predicted root cause component is MG01\nThe 1-th predicted root cause reason is high CPU usage\nThe 2-th predicted root cause component is Tomcat04\nThe 2-th predicted root cause reason is network latency"\n'
    + 'task_3,"Sometime on a day nobody wrote down.","The only predicted root cause component is X"\n'
    + 'task_3,"On March 9, 2021, from 01:00 to 01:30, one failure.","The only predicted root cause component is Y"\n';
  const base = 'instruction,prediction,groundtruth,passed,failed,score,row_id,task_index\n'
    + '"On March 4, 2021, within the time range of 14:30 to 15:00, a single failure was detected.","{""1"": {""root cause occurrence datetime"": ""2021-03-04 14:56:30"", ""root cause component"": ""MG02""}}",x,,,0,1,task_1\n'
    + '"Within the time range of March 7, 2021, from 16:00 to 16:30, there were two failures.","The answer: {""2"": {""root cause component"": ""Tomcat04""}, ""1"": {""root cause component"": ""MG01"", ""root cause reason"": ""high CPU usage""}}",x,,,0,2,task_6\n';
  const lb = O.labels(rec, qry, { system: 'Bank', baselineCsv: base });
  assert.equal(lb.offset, -28800);
  assert.deepEqual(lb.unmatched, [{ row: 3, task: 'task_3' }, { row: 4, task: 'task_3' }]);
  const [a, b] = lb.labels;
  assert.deepEqual(a.incident, { symptom: 'service-failure', from: 1614839400, to: 1614841200, system: 'Bank' });
  assert.deepEqual(a.asks, ['time']);
  assert.deepEqual(a.failures, [{ component: 'Mysql02', reason: 'high memory usage', time: 1614841020 }]);
  assert.deepEqual(a.baseline, [{ component: 'MG02', reason: null, time: 1614840990 }]);
  assert.deepEqual(b.failures.map(f => f.component), ['MG01', 'Tomcat04']);
  assert.deepEqual(b.asks, ['component', 'reason']);
  assert.deepEqual(b.baseline.map(p => p.component), ['MG01', 'Tomcat04']);
  assert.deepEqual(O.parsePrediction('not json', 0), []);
  assert.deepEqual(O.parsePrediction('{"1": 5}', 0), []);
  assert.equal(O.windowStart('March 7, 2021, from 23:30 to March 8, 2021, at 00:00', 0), Date.UTC(2021, 2, 7, 23, 30) / 1000);
  assert.equal(O.windowStart('no date here', 0), null);
  assert.equal(O.offsetOf([]), 0);
});

test('localize: the step that is unusual for its series wins over a burst its series makes every two hours', () => {
  const recs = fleet(), r = L.localizeWindow(recs, { from: W, to: W + 1800 });
  const top = r.components[0];
  assert.equal(top.component, 'Tomcat01');
  assert.equal(top.family, 'cpu');
  assert.equal(top.reason, 'high CPU usage');
  assert.equal(top.onset, W + 720);
  assert.ok(top.evidence[0].refs >= 5 && top.evidence[0].pct > 0.95, JSON.stringify(top.evidence[0]));
  const mg = r.components.find(c => c.component === 'MG01');
  assert.ok(!mg || mg.score < top.score, 'the routine disk burst ranks below');
  assert.ok(!r.components.some(c => c.evidence.some(e => e.family === 'traffic')), 'traffic never ranks');
  assert.ok(r.checked >= 5 && r.calibrated >= 1);
  // without the step, nothing on Tomcat01 stands out
  const quiet = L.localizeWindow(fleet({ step: false }), { from: W, to: W + 1800 });
  assert.ok(!quiet.components.length || quiet.components[0].component !== 'Tomcat01');
  assert.throws(() => L.localizeWindow(recs, { from: W, to: W }), /from < to/);
});

test('localize: no history means an unknown share (0.5), network says its class and no reason, many series are corrected', () => {
  const recs = [];
  for (let t = W - 1800; t < W + 1800; t += 60) {
    recs.push({ t, component: 'A', metric: 'net', family: 'network', value: t >= W + 600 ? 10 : 1000 });
    for (let k = 0; k < 6; k++) recs.push({ t, component: 'B', metric: `disk${k}`, family: 'disk-io', value: t >= W + 900 && k === 0 ? 50 : 10 + (t % 120 ? 0 : 1) });
  }
  const r = L.localizeWindow(recs, { from: W, to: W + 1800 });
  const a = r.components.find(c => c.component === 'A');
  assert.equal(a.reason, null);
  assert.match(a.faultClass, /latency or packet loss/);
  assert.equal(a.evidence[0].pct, 0.5);
  assert.equal(r.calibrated, 0);
  const b = r.components.find(c => c.component === 'B');
  assert.equal(b.evidence[0].series, 6);
  assert.ok(b.score < a.score, 'the best of six series is discounted');
  // a series flat at zero: its floor comes from its own history, not 1e-6
  const s = { points: [0, 0, 0, 0, 40, 0, 0, 0].map((v, i) => ({ t: i * 60, v })) };
  assert.equal(L.floorOf(s), 0.5);
  assert.equal(L.floorOf(s), 0.5, 'kept');
  assert.equal(L.changeAt([{ t: 0, v: 1 }, { t: 60, v: 1 }], 0, 120), null);
  assert.equal(L.localizeWindow([], { from: W, to: W + 60 }).components.length, 0);
});

test('scoring: OpenRCA points per failure and element; time within a minute; order matters', () => {
  const label = { asks: ['time', 'component', 'reason'], failures: [{ component: 'A', reason: 'high CPU usage', time: 1000 }, { component: 'B', reason: 'network latency', time: 2000 }] };
  const full = L.scoreTask([{ component: 'A', reason: 'high CPU usage', time: 1060 }, { component: 'B', reason: 'network latency', time: 1950 }], label);
  assert.equal(full.score, 1);
  const half = L.scoreTask([{ component: 'A', reason: null, time: 1061 }], label);
  assert.equal(half.score, 1 / 6);
  assert.equal(L.scoreTask(null, label).score, 0);
  assert.equal(L.scoreTask([{ component: 'A' }], { asks: [], failures: label.failures }).score, 0);
  assert.equal(L.scoreTask({ component: 'A', reason: 'x', time: NaN }, { asks: ['component', 'time'], failures: [label.failures[0]] }).score, 0.5);
  const s = L.summarize([full, half]);
  assert.deepEqual(s.per.component, { points: 4, correct: 3, accuracy: 0.75 });
  assert.equal(s.fullyCorrect, 0.5);
  assert.equal(s.score, +((1 + 1 / 6) / 2).toFixed(3));
  assert.deepEqual(L.predictionsOf([{ component: 'B', reason: null, onset: 50 }, { component: 'A', reason: 'r', onset: 10 }], 2).map(p => p.component), ['A', 'B']);
});

test('rca: the component-fault rule ranks from metric records, says nothing without them, and rca eval scores it', () => {
  const s = new MemStore();
  s.append('metric', fleet());
  const inc = { symptom: 'service-failure', from: W, to: W + 1800 };
  const d = diagnose(s, inc);
  const h = d.hypotheses.find(x => x.rule === 'component-fault');
  assert.equal(d.hypotheses[0].rule, 'component-fault');
  assert.equal(h.component, 'Tomcat01');
  assert.match(h.title, /Tomcat01: CPU changed first and most/);
  assert.match(h.evidence[0].what, /OSLinux-CPU_CPU_CPUCpuUtil on Tomcat01: 2\d\.?\d* → 9\d/);
  assert.ok(h.score >= 0.75, String(h.score));
  assert.equal(h.targets.onset, W + 720);
  // GPU-fleet incidents in a store with no metric records: the rule stays out of the ranking
  const none = diagnose(new MemStore(), { symptom: 'latency', pool: 'p', from: W, to: W + 1800 });
  assert.ok(!none.hypotheses.some(x => x.rule === 'component-fault') && none.ruledOut.includes('component-fault'));
  const labels = [{ incident: inc, cause: 'component-fault', asks: ['time', 'component', 'reason'], failures: [{ component: 'Tomcat01', reason: 'high CPU usage', time: W + 750 }], baseline: [{ component: 'MG01', reason: 'high CPU usage', time: W }] },
    { incident: inc, cause: 'component-fault' }];
  const ev = evaluate(s, labels);
  assert.equal(ev.top1, 1);
  assert.equal(ev.localization.tasks, 1);
  assert.equal(ev.localization.score, 1);
  assert.equal(ev.baseline.score, +(1 / 3).toFixed(3));
  assert.ok(!ev.rows[1].locate, 'a label without failures is not scored on them');
  assert.equal(evaluate(s, [{ incident: inc, cause: 'component-fault' }]).localization, undefined);
});

test('CLI: data import openrca with labels and a baseline, rca localize, rca eval', () => {
  const d = tmp(), sys = path.join(d, 'Bank'), tel = path.join(sys, 'telemetry', '2021_03_09', 'metric'), store = path.join(d, 'store'), labels = path.join(d, 'labels.jsonl');
  fs.mkdirSync(tel, { recursive: true });
  const rows = fleet().filter(r => r.family !== 'traffic').map(r => `${r.t},${r.component},${r.metric},${r.value}`);
  fs.writeFileSync(path.join(tel, 'metric_container.csv'), 'timestamp,cmdb_id,kpi_name,value\n' + rows.join('\n') + '\n');
  const local = new Date((W + 8 * 3600) * 1000), dt = t => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 19).replace('T', ' ');
  fs.writeFileSync(path.join(sys, 'record.csv'), `level,component,timestamp,datetime,reason\npod,Tomcat01,${W + 720}.0,${dt(W + 720)},high CPU usage\n`);
  const when = `March ${local.getUTCDate()}, 2021, within the time range of ${String(local.getUTCHours()).padStart(2, '0')}:00 to ${String(local.getUTCHours()).padStart(2, '0')}:30`;
  fs.writeFileSync(path.join(sys, 'query.csv'), `task_index,instruction,scoring_points\ntask_7,"On ${when}, one failure.","The only root cause occurrence time is within 1 minutes (i.e., <=1min) of ${dt(W + 720)}\nThe only predicted root cause component is Tomcat01\nThe only predicted root cause reason is high CPU usage"\n`);
  fs.writeFileSync(path.join(d, 'agent.csv'), `instruction,prediction\n"On ${when}, one failure.","{""1"": {""root cause component"": ""MG01""}}"\n`);
  const imp = run(['data', 'import', 'openrca', sys, '--store', store, '--labels-out', labels, '--baseline', path.join(d, 'agent.csv')]);
  assert.equal(imp.status, 0, imp.stderr);
  assert.match(imp.stdout, /1 labeled tasks, 1 with a baseline prediction/);
  assert.match(imp.stdout, /metric: \d+ written/);
  const loc = run(['rca', 'localize', '--store', store, '--from', String(W), '--to', String(W + 1800), '--json']);
  assert.equal(loc.status, 0, loc.stderr);
  assert.equal(JSON.parse(loc.stdout).localize.components[0].component, 'Tomcat01');
  const txt = run(['rca', 'localize', '--store', store, '--from', String(W), '--to', String(W + 1800)]);
  assert.match(txt.stdout, /1\. Tomcat01 {2}CPU \(high CPU usage\)/);
  assert.equal(JSON.parse(loc.stdout).localize.method, 'calibrated', 'records with fault families pick the calibrated method');
  assert.match(run(['rca', 'localize', '--method', 'calibrated', '--store', store, '--from', String(T0 - 86400 * 30), '--to', String(T0 - 86400 * 30 + 1800)]).stdout, /No component's series changed/);
  // an empty window has no families to go by: the change-point method says why it found nothing
  assert.match(run(['rca', 'localize', '--store', store, '--from', String(T0 - 86400 * 30), '--to', String(T0 - 86400 * 30 + 1800)]).stdout, /No component stands out: no metric records/);
  const chg = JSON.parse(run(['rca', 'localize', '--method', 'change', '--at', String(W + 720), '--store', store, '--from', String(W), '--to', String(W + 1800), '--json']).stdout).localize;
  assert.equal(chg.method, 'change');
  assert.equal(chg.atSource, 'given');
  assert.ok(chg.ranked.length > 0);
  const bad0 = run(['rca', 'localize', '--method', 'baro', '--store', store, '--from', String(W), '--to', String(W + 1800)]);
  assert.notEqual(bad0.status, 0);
  assert.match(bad0.stderr + bad0.stdout, /--method is change or calibrated/);
  assert.notEqual(run(['rca', 'localize', '--store', store]).status, 0);
  const ev = run(['rca', 'eval', '--store', store, '--labels', labels]);
  assert.equal(ev.status, 0, ev.stderr);
  assert.match(ev.stdout, /component-fault, scored like OpenRCA: mean task score 1\.000/);
  assert.match(ev.stdout, /baseline in the labels, scored the same way: mean task score 0\.000/);
  assert.match(ev.stdout, /predicted Tomcat01 \/ high CPU usage/);
  const bad = run(['data', 'import', 'openrca', tel, '--store', store, '--labels-out', labels]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /needs the system's record\.csv and query\.csv/);
  const empty = run(['data', 'import', 'openrca', path.join(sys, 'record.csv'), '--store', store, '--json']);
  assert.match(empty.stdout + empty.stderr, /no OpenRCA telemetry/);
});
