// RCAEval cases (metrics, logs, traces of a microservice system with an injected fault) and the component localizer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as R from '../src/adapters/rcaeval.mjs';
import * as L from '../src/localize.mjs';
import * as RCA from '../src/rca.mjs';
import { DataStore } from '../src/store.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rcaeval-'));
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });

// A synthetic case in RCAEval's layout: 20 minutes at 1 s, a CPU fault on checkoutservice at minute 10. Its callers'
// latency rises a little, redis's memory (near-constant while healthy) steps up 4%, and every series has some noise.
const T0 = 1705353840, INJ = T0 + 600, END = T0 + 1200;
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
function makeCase(dir, { fault = true, name = 're2ob_checkoutservice_cpu_1' } = {}) {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  const head = ['time', 'checkoutservice_cpu', 'frontend_cpu', 'redis_mem', 'frontend_latency-90', 'checkoutservice_latency-90'];
  const rows = [head.join(',')];
  for (let t = T0; t < END; t++) {
    const on = fault && t >= INJ;
    rows.push([t, (on ? 20 : 0.4) + rnd() * 0.2, 5 + rnd(), 3.0e6 * (1 + rnd() * 0.0001) + (on ? 0.12e6 : 0), (on ? 0.35 : 0.3) + rnd() * 0.05, (on ? 0.9 : 0.2) + rnd() * 0.05].join(','));
  }
  fs.writeFileSync(path.join(d, 'metrics.csv'), rows.join('\n') + '\n');
  const logs = ['timestamp,container_name,message'];
  for (let t = T0; t < END; t += 2) logs.push(`${t},frontend,"request served, ok"`, `${t},checkoutservice,${t >= INJ && fault ? '"error: deadline exceeded, retrying"' : 'placed order'}`);
  fs.writeFileSync(path.join(d, 'logs.csv'), logs.join('\n') + '\n');
  const spans = ['traceID,spanID,serviceName,startTimeMillis,duration,statusCode'];
  for (let t = T0; t < END; t += 5) spans.push(`a${t},s${t},checkoutservice,${t * 1000},${t >= INJ && fault ? 90000 : 20000},${t >= INJ && fault && t % 10 === 0 ? 500 : 200}`);
  fs.writeFileSync(path.join(d, 'traces.csv'), spans.join('\n') + '\n');
  fs.writeFileSync(path.join(d, 'inject_time.txt'), String(INJ));
  return d;
}

test('column and case names: services keep their hyphens; RE3 fault codes parse', () => {
  assert.deepEqual(R.splitColumn('frontend-external_latency-90'), { component: 'frontend-external', metric: 'latency-90' });
  assert.deepEqual(R.splitColumn('PassthroughCluster'), { component: 'PassthroughCluster', metric: 'value' });
  assert.deepEqual(R.parseCaseName('re2ob_checkoutservice_cpu_1'), { suite: 'RE2', system: 'ob', service: 'checkoutservice', fault: 'cpu', repetition: 1 });
  assert.deepEqual(R.parseCaseName('re3tt_ts-route-service_f4_3'), { suite: 'RE3', system: 'tt', service: 'ts-route-service', fault: 'f4', repetition: 3 });
  assert.equal(R.parseCaseName('something-else'), null);
});

test('wide metrics: averaged per step, milliseconds read as seconds, blanks skipped, no time column refused', () => {
  const text = 'time,a_cpu,b_mem\n1000000,1,\n1000001,3,7\n1000010,5,9\n';
  const one = R.metricsWide(text);
  assert.equal(one.filter(r => r.component === 'a').length, 3);
  assert.equal(one.filter(r => r.component === 'b').length, 2, 'a blank cell is no value, not zero');
  const ten = R.metricsWide(text, { step: 10 });
  assert.deepEqual(ten.filter(r => r.component === 'a').map(r => [r.t, r.value]), [[1000000, 2], [1000010, 5]]);
  assert.equal(R.metricsWide('timestamp,a_cpu\n1700000000000,2\n')[0].t, 1700000000, 'epoch ms → s');
  assert.throws(() => R.metricsWide('when,a_cpu\n1,2\n'), /time/);
  assert.deepEqual(R.metricsWide(''), []);
});

test('logs and traces become per-step counts, error counts and latency', () => {
  const logs = R.logsToMetrics('timestamp,container_name,message\n120,a,"ok, fine"\n130,a,"java.lang.Exception: boom"\n130,b,HTTP 503 from upstream\n200,a,ok\n', { step: 60 });
  const v = (c, m, t) => logs.find(r => r.component === c && r.metric === m && r.t === t)?.value;
  assert.equal(v('a', 'log-lines', 120), 2);
  assert.equal(v('a', 'log-errors', 120), 1);
  assert.equal(v('b', 'log-errors', 120), 1, 'a 5xx status counts as an error');
  assert.equal(v('a', 'log-errors', 180), 0);
  assert.throws(() => R.logsToMetrics('when,who\n1,a\n'), /timestamp/);
  assert.deepEqual(R.logsToMetrics(''), []);
  const tr = R.tracesToMetrics('serviceName,startTimeMillis,duration,statusCode\ns,120000,10,200\ns,121000,30,500\ns,125000,20,200\n', { step: 60 });
  assert.equal(R.tracesToMetrics('serviceName,startTime,duration\ns,1705353846000000,5\n')[0].t, 1705353840, 'startTime in microseconds');
  const w = m => tr.find(r => r.metric === m).value;
  assert.equal(w('trace-spans'), 3);
  assert.equal(w('trace-errors'), 1);
  assert.equal(w('trace-p95'), 30);
  assert.equal(tr[0].t, 120, 'startTimeMillis is milliseconds');
  assert.throws(() => R.tracesToMetrics('a,b\n1,2\n'), /serviceName/);
});

test('a case directory: records from all three sources, and its label', () => {
  const d = makeCase(tmp());
  const c = R.readCase(d, { step: 10 });
  assert.equal(c.case, 're2ob_checkoutservice_cpu_1');
  assert.equal(c.inject, INJ);
  assert.ok(c.records.some(r => r.metric === 'log-errors') && c.records.some(r => r.metric === 'trace-p95'));
  assert.deepEqual(c.label, { incident: { id: c.case, symptom: 'service', from: INJ, to: c.end, start: T0 }, cause: 'component', component: 'checkoutservice', fault: 'cpu' });
  const empty = path.join(tmp(), 'x'); fs.mkdirSync(empty);
  assert.throws(() => R.readCase(empty), /no metrics\.csv/);
  // no inject time or an unparseable name: records, no label
  const d2 = path.join(tmp(), 'custom-case'); fs.mkdirSync(d2); fs.copyFileSync(path.join(d, 'metrics.csv'), path.join(d2, 'metrics.csv'));
  const c2 = R.readCase(d2);
  assert.equal(c2.label, null);
  assert.equal(c2.inject, null);
});

test('normal range: IQR first, then the standard deviation, then 1; a level floor for near-constant series', () => {
  assert.equal(L.normalRange([1, 2, 3, 4, 5]).by, 'iqr');
  assert.equal(L.normalRange([1, 2, 5, 5, 5, 5, 8, 9]).by, 'iqr');
  assert.equal(L.normalRange([5, 5, 5, 5, 5, 5, 5, 9]).by, 'sd');
  assert.equal(L.normalRange([2, 2, 2]).by, 'constant');
  assert.equal(L.normalRange([2, 2, 2]).scale, 1);
  const lvl = L.normalRange([1000, 1001, 1000, 1001], { minRel: 0.01 });
  assert.equal(lvl.by, 'level');
  assert.equal(lvl.scale, 10.005);
  assert.equal(L.normalRange([NaN]), null);
  assert.equal(L.faultOf('cpu'), 'cpu'); assert.equal(L.faultOf('diskio'), 'disk'); assert.equal(L.faultOf('latency-90'), 'latency');
  assert.equal(L.faultOf('socket'), 'socket'); assert.equal(L.faultOf('log-errors'), 'errors'); assert.equal(L.faultOf('workload'), 'load');
  assert.equal(L.faultOf('mem'), 'mem'); assert.equal(L.faultOf('weird'), 'other');
});

test('ranking: the faulty service first, the near-constant series does not win on a 4% step', () => {
  const c = R.readCase(makeCase(tmp()), { step: 10 });
  const s = L.seriesOf(c.records);
  const r = L.rank(s, INJ, { from: T0, to: END });
  assert.equal(r[0].component, 'checkoutservice');
  assert.equal(r[0].fault, 'cpu');
  assert.ok(r[0].peakAt >= INJ);
  // without the level floor, redis's memory (IQR ≈ 0 while healthy) jumps to the top on a 4% step
  const raw = L.rank(L.seriesOf(c.records.filter(r => !/^(log|trace)-/.test(r.metric))), INJ, { from: T0, to: END, minRel: 0 });
  assert.equal(raw[0].component, 'redis');
  // too little history before the change: nothing to rank
  assert.deepEqual(L.rank(s, T0 + 30, { from: T0, to: END, minBefore: 10 }), []);
  assert.deepEqual(L.seriesOf([{ component: 'a', metric: 'x', value: 'n/a', t: 1 }, { metric: 'x', value: 1, t: 1 }, null]), []);
});

test('onset: found just after the fault, nothing in a healthy period, one series alone is not enough', () => {
  const c = R.readCase(makeCase(tmp()), { step: 10 });
  const s = L.seriesOf(c.records);
  const on = L.onset(s, { from: T0, to: END });
  assert.ok(on && on.t >= INJ - 60 && on.t <= INJ + 120, `onset ${on && on.t - INJ}`);
  assert.ok(on.series.length >= 3);
  const quiet = L.seriesOf(R.readCase(makeCase(tmp(), { fault: false }), { step: 10 }).records);
  assert.equal(L.onset(quiet, { from: T0, to: END }), null);
  assert.equal(L.onset(s, { from: T0, to: END, minSeries: 99 }), null);
  assert.equal(L.onset([], {}), null);
});

test('localize over a store, diagnose names the component, eval scores component labels', () => {
  const store = new DataStore(tmp());
  const c = R.readCase(makeCase(tmp()), { step: 10 });
  store.append('metric', c.records);
  const given = L.localize(store, { from: T0, to: END, at: INJ });
  assert.equal(given.atSource, 'given');
  assert.equal(given.ranked[0].component, 'checkoutservice');
  const found = L.localize(store, { from: T0, to: END });
  assert.equal(found.atSource, 'onset');
  assert.equal(found.ranked[0].component, 'checkoutservice');
  assert.equal(L.localize(store, { from: T0, to: END, components: ['frontend'] }).found, false, 'frontend alone never changed');
  assert.match(L.localize(new DataStore(tmp()), { from: T0, to: END }).why, /no metric records/);

  const d = RCA.diagnose(store, c.label.incident);
  assert.equal(d.components[0].component, 'checkoutservice');
  assert.match(d.narrative, /Component that moved most: checkoutservice/);
  assert.match(RCA.markdown(d), /Components that moved most/);
  const ev = RCA.evaluate(store, [c.label, { incident: { ...c.label.incident, id: 'wrong' }, cause: 'component', component: 'nope' }]);
  assert.equal(ev.top1, 0.5);
  assert.deepEqual(ev.rows.map(r => r.rank), [1, null]);
  // an ordinary incident in a store with no metric records: no components, nothing added
  const plain = RCA.diagnose(new DataStore(tmp()), { symptom: 'latency', pool: 'p', from: INJ, to: END });
  assert.equal(plain.components, undefined);
});

test('CLI: import a case with its label, localize, evaluate', () => {
  const dir = tmp(), s = path.join(dir, 'store'), labels = path.join(dir, 'labels.jsonl'), d = makeCase(dir);
  const imp = run('data', 'import', 'rcaeval', d, '--store', s, '--labels-out', labels, '--json');
  assert.equal(imp.status, 0, imp.stderr);
  assert.ok(JSON.parse(imp.stdout).imported.metric.written > 500);
  assert.equal(JSON.parse(fs.readFileSync(labels, 'utf8').trim()).component, 'checkoutservice');
  const txt = run('rca', 'localize', '--from', String(T0), '--to', String(END), '--at', String(INJ), '--store', s);
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, /1\. checkoutservice {2}cpu/);
  const js = JSON.parse(run('rca', 'localize', '--from', String(T0), '--to', String(END), '--store', s, '--json').stdout);
  assert.equal(js.localize.ranked[0].component, 'checkoutservice');
  assert.match(run('rca', 'localize', '--from', String(T0), '--to', String(T0 + 100), '--store', s).stdout, /No component stands out/);
  assert.notEqual(run('rca', 'localize', '--store', s).status, 0);
  const ev = run('rca', 'eval', '--labels', labels, '--store', s);
  assert.equal(ev.status, 0, ev.stderr);
  assert.match(ev.stdout, /top-1 100%/);
  assert.match(ev.stdout, /component:checkoutservice, ranked 1/);
  const bad = run('data', 'import', 'rcaeval', path.join(d, 'metrics.csv'), '--store', s);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /case directory/);
});
