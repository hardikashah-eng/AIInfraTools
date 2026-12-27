// SwissAI serving trace import, gateway incident closing and flood control, and fleetops availability.
// The fixtures are synthetic rows in the trace's columns: the dataset's card tags its license "other".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { DataStore } from '../src/store.mjs';
import * as SW from '../src/adapters/swissai.mjs';
import * as Detect from '../src/detect.mjs';
import { availability } from '../src/availability.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const T0 = 1754000400; // 2025-07-31T22:20:00Z, on a 5-minute boundary
const iso = t => new Date(t * 1000).toISOString();
const row25 = (t, { model = 'Qwen/Qwen3-32B', error = false, dur = 10, tin = 100, tout = 20 } = {}) =>
  JSON.stringify({ id: `r${t}`, status: error ? 'ERROR' : 'DEFAULT', model, created_at: iso(t), finished_at: dur == null ? null : iso(t + dur), reported_token_input: tin, reported_token_output: tout, model_parameters: { temperature: 0.7, max_tokens: 'null' } });

test('toSeconds: ISO with and without zones, epoch seconds and milliseconds, junk', () => {
  assert.equal(SW.toSeconds('2025-07-31T22:00:00.003Z'), 1753999200.003);
  assert.equal(SW.toSeconds('2025-07-31 15:00:00.003-07'), 1753999200.003);
  assert.equal(SW.toSeconds('2025-07-31 15:00:00-07:00'), 1753999200);
  assert.equal(SW.toSeconds('2025-08-01 03:30:00+0530'), 1753999200);
  assert.equal(SW.toSeconds('2025-07-31 22:00:00'), 1753999200, 'no zone is UTC');
  assert.equal(SW.toSeconds(1734312593.974), 1734312593.974);
  assert.equal(SW.toSeconds('1734312593974'), 1734312593.974, 'milliseconds');
  for (const v of [null, undefined, '', 'yesterday', '2025-13', NaN]) assert.ok(Number.isNaN(SW.toSeconds(v)), String(v));
});

test('requestOf: both layouts; unknown end and tokens are NaN, never zero; rows without the essentials are skipped', () => {
  const a = SW.requestOf(JSON.parse(row25(T0, { error: true, dur: 0.07, tin: -1, tout: -1 })));
  assert.deepEqual([a.model, a.t0, a.error, Number.isNaN(a.tin), Number.isNaN(a.tout)], ['Qwen/Qwen3-32B', T0, true, true, true]);
  assert.ok(Math.abs(a.t1 - (T0 + 0.07)) < 1e-6);
  const b = SW.requestOf({ id: 'x', model: 'meta-llama/Meta-Llama-3.1-70B-Instruct', start_time: 1734312593.5, end_time: null, input_tokens: 174, output_tokens: 32, level: 'DEFAULT' });
  assert.deepEqual([b.error, Number.isNaN(b.t1), b.tin, b.tout], [false, true, 174, 32]);
  assert.ok(Number.isNaN(SW.requestOf({ model: 'm', start_time: 10, end_time: 5, level: 'ERROR' }).t1), 'an end before the start is unknown');
  for (const r of [null, 'x', {}, { model: 'm', status: 'DEFAULT' }, { created_at: iso(T0), status: 'DEFAULT' }, { model: 'm', created_at: iso(T0) }]) assert.equal(SW.requestOf(r), null);
});

test('rowsOf: JSON lines or CSV (quoted commas), blank lines skipped, broken lines counted', () => {
  const st = { lines: 0, bad: 0 };
  const j = [...SW.rowsOf([row25(T0), '', '{not json', row25(T0 + 1) + '\r'], st)];
  assert.equal(j.length, 2); assert.deepEqual(st, { lines: 3, bad: 1 });
  const st2 = { lines: 0, bad: 0 };
  const c = [...SW.rowsOf(['id,status,model,created_at,finished_at', 'a,DEFAULT,"org/m, v2",2025-07-31T22:00:00Z,2025-07-31T22:00:02Z', 'b,ERROR,"say ""hi""",x,y', 'short,row'], st2)];
  assert.equal(c.length, 2); assert.equal(c[0].model, 'org/m, v2'); assert.equal(c[1].model, 'say "hi"'); assert.equal(st2.bad, 1);
});

test('swissai: windows per model with exact counts, latency of successes only, unfinished and token means', () => {
  const lines = [
    row25(T0 + 1), row25(T0 + 2, { dur: 30 }), row25(T0 + 3, { error: true, dur: 0.1, tin: -1, tout: -1 }), row25(T0 + 4, { dur: null }),
    row25(T0 + 301, { model: 'other' }), row25(T0 + 302, { model: 'other', error: true, dur: 1800 }), '{"model":"m"}', '{broken',
  ];
  const x = SW.swissai(lines, { windowS: 300, gateway: 'gw' });
  assert.deepEqual([x.stats.requests, x.stats.failed, x.stats.unfinished, x.stats.skipped, x.stats.bad, x.stats.models], [6, 2, 1, 1, 1, 2]);
  assert.equal(x.stats.from, T0 + 1); assert.equal(x.stats.to, T0 + 302);
  const q = x.gateway.find(r => r.model === 'Qwen/Qwen3-32B');
  assert.equal(q.t, T0 + 300, 'stamped at the window end'); assert.equal(q.gateway, 'gw'); assert.equal(q.windowS, 300);
  assert.deepEqual([q.requests, q.failed, q.failRate, q.unfinished, q.requestsTimed], [4, 1, 0.25, 1, 2]);
  assert.equal(q.latencyP50, 20); assert.equal(q.failedLatencyP50, 0.1, 'failures are timed apart');
  assert.equal(q.islMean, 100, 'unknown token counts (-1) are left out of the means'); assert.equal(q.oslMean, 20);
  const o = x.gateway.find(r => r.model === 'other');
  assert.deepEqual([o.t, o.requests, o.failed, o.failRate, o.failedLatencyP50, o.latencyP99], [T0 + 600, 2, 1, 0.5, 1800, 10]);
  // the 2024 layout through the same path
  const y = SW.swissai([JSON.stringify({ id: 'a', model: 'L', start_time: T0, end_time: T0 + 2, input_tokens: -1, output_tokens: null, level: 'ERROR' })], { windowS: 60 });
  assert.deepEqual([y.gateway[0].failed, y.gateway[0].failRate, y.gateway[0].gateway, y.gateway[0].windowS, y.gateway[0].islMean], [1, 1, 'swissai', 60, undefined]);
  assert.throws(() => SW.swissai([], { windowS: 0 }), /positive/);
  assert.deepEqual(SW.swissai([]).stats.models, 0);
});

// gateway windows straight into a store: n(i) requests and failRate fail(i) in window i (5 minutes); skip(i) leaves a gap
function windows(s, { model = 'm', count = 288 * 3, reqs = () => 100, fail = () => 0, lat = () => 2, skip = () => false, start = T0 } = {}) {
  const rs = [];
  for (let i = 0; i < count; i++) {
    if (skip(i)) continue;
    const n = reqs(i), f = Math.round(fail(i) * n);
    rs.push({ t: start + (i + 1) * 300, gateway: 'gw', model, windowS: 300, requests: n, failed: f, rate: n / 300, failRate: n ? f / n : 0, latencyP99: lat(i), requestsTimed: n - f });
  }
  s.append('gateway', rs);
}

test('detectGateway: bursty traffic with hours of silence splits into one incident per burst, each ending at its last bad window', () => {
  const s = new MemStore();
  // traffic only in two bursts per day; the second day's two bursts fail
  const live = i => (i % 288 >= 100 && i % 288 < 110) || (i % 288 >= 200 && i % 288 < 210);
  windows(s, { skip: i => !live(i), fail: i => (i >= 288 * 2 && live(i) && i % 288 < 108 && i % 288 >= 104 ? 0.6 : i >= 288 * 2 + 200 && i < 288 * 2 + 206 ? 0.6 : 0) });
  const err = Detect.detectGateway(s, {}).filter(i => i.symptom === 'errors');
  assert.equal(err.length, 2, 'two bursts, two incidents');
  for (const e of err) assert.ok(e.to - e.from <= 7 * 300, `an incident covers its burst, not the silence (${(e.to - e.from) / 300} windows)`);
  assert.equal(err[0].to, T0 + (288 * 2 + 108) * 300, 'ends at the last failing window');
  assert.ok(err[0].alarmAt <= err[0].to && err[1].alarmAt <= err[1].to);
});

test('detectGateway: a long outage does not become its own baseline; tiny rate blips and unwatchable models are left alone', () => {
  // ten quiet windows an hour with few requests and a retry storm during a 12-hour outage
  const s = new MemStore();
  const out = i => i >= 288 * 2 && i < 288 * 2 + 144;
  windows(s, { reqs: i => (out(i) ? 300 : 8), fail: i => (out(i) ? 0.9 : 0) });
  const err = Detect.detectGateway(s, {}).filter(i => i.symptom === 'errors');
  assert.equal(err.length, 1);
  assert.ok(err[0].to - err[0].from >= 140 * 300, `the whole outage is one incident (${(err[0].to - err[0].from) / 3600} h)`);
  // 0.1% → 0.3% on a busy model: statistically real, not an availability incident
  const b = new MemStore();
  windows(b, { reqs: () => 5000, fail: i => (i >= 600 && i < 620 ? 0.003 : 0.001) });
  assert.equal(Detect.detectGateway(b, {}).filter(i => i.symptom === 'errors').length, 0);
  assert.equal(Detect.detectGateway(b, { minRateExcess: 0.001 }).filter(i => i.symptom === 'errors').length, 1, 'the threshold is a parameter');
  // a model that never succeeds (a wrong name) and one with too few requests are not watched
  const c = new MemStore();
  windows(c, { model: 'typo', fail: () => 1 });
  windows(c, { model: 'tiny', count: 40, reqs: () => 4, fail: i => (i > 30 ? 1 : 0) });
  assert.deepEqual(Detect.detectGateway(c, {}).filter(i => i.symptom === 'errors'), []);
});

test('detectGateway: a latency run ends at its last high window and splits across a quiet gap', () => {
  const s = new MemStore();
  const high = i => (i >= 600 && i < 606) || (i >= 620 && i < 626); // 70 minutes apart, inside one CUSUM run
  windows(s, { lat: i => (high(i) ? 20 : 2 + 0.1 * (i % 5)) });
  const lat = Detect.detectGateway(s, { maxGapS: 3600 }).filter(i => i.symptom === 'latency');
  assert.equal(lat.length, 2, 'two slow spells more than an hour apart');
  assert.equal(lat[0].to, T0 + 606 * 300); assert.equal(lat[1].to, T0 + 626 * 300);
  assert.equal(lat[1].alarmAt, T0 + 621 * 300, 'the second spell alarms at its first slow window');
  assert.equal(Detect.detectGateway(s, { maxGapS: 86400 }).filter(i => i.symptom === 'latency').length, 1, 'a long gap allowance keeps one');
});

test('availability: exact counts, SLO as % or ratio, never-served and low-volume models apart, worst days, estimates flagged', () => {
  const D = 86400, day0 = Math.floor(T0 / D) * D + D;
  const recs = [
    ...Array.from({ length: 48 }, (_, h) => ({ t: day0 + (h + 1) * 3600, gateway: 'gw', model: 'a', windowS: 3600, requests: 1000, failed: h === 30 ? 400 : 1 })),
    { t: day0 + 3600, gateway: 'gw', model: 'typo', windowS: 3600, requests: 50, failed: 50 },
    { t: day0 + 3600, gateway: 'gw', model: 'small', windowS: 3600, requests: 20, failed: 1 },
    { t: day0 + 3600, gateway: 'other', model: 'b', windowS: 60, rate: 10, failRate: 0.001 },
    { t: day0 + 3600, gateway: 'gw', model: 'nocount', windowS: 60, latencyP99: 3 },
  ];
  const r = availability(recs, { slo: 99.5, minRequests: 200 });
  const a = r.models.find(m => m.model === 'a');
  assert.deepEqual([a.requests, a.failed, a.met, a.exact], [48000, 447, false, true]);
  assert.equal(a.availability, Math.round((1 - 447 / 48000) * 1e6) / 1e6);
  assert.equal(a.errorBudget, 240); assert.ok(Math.abs(a.budgetSpent - 447 / 240) < 0.001);
  assert.equal(a.periods.length, 2); assert.equal(a.worst.length, 1); assert.equal(a.worst[0].t, day0 + D, 'the second day spent the budget');
  assert.deepEqual(r.neverServed.map(x => x.model), ['typo']);
  assert.deepEqual(r.lowVolume.map(x => x.model), ['small']);
  assert.equal(r.skipped, 1);
  const b = r.models.find(m => m.model === 'b');
  assert.equal(b.exact, false); assert.equal(r.exact, false); assert.equal(b.requests, 600);
  assert.equal(r.fleet.models, 2); assert.equal(r.fleet.breached, 1); assert.equal(r.fleet.met, 1);
  assert.equal(r.fleet.withAll.requests, 48000 + 600 + 50 + 20);
  assert.equal(availability(recs, { slo: 0.995 }).slo, 0.995);
  assert.equal(availability(recs, { gateway: 'other' }).models.length, 1);
  assert.equal(availability(recs, { by: null }).models[0].periods.length, 0);
  assert.equal(availability(recs, { by: 'hour' }).models.find(m => m.model === 'a').periods.length, 48);
  for (const slo of [0, 100, 150, -1]) assert.throws(() => availability(recs, { slo }), /SLO/);
});

test('availability: an idle period (zero requests) is never a worst period, and an idle model is not judged', () => {
  const H = 3600, t0 = Math.floor(T0 / 86400) * 86400 + 86400;
  // 12 busy hours then 12 idle ones, as a rate-only source (rate 0, failRate 0) and as counts (requests 0)
  const day = (model, idle) => Array.from({ length: 24 }, (_, h) => h < 12
    ? { t: t0 + (h + 1) * H, gateway: 'gw', model, windowS: H, requests: 1000, failed: h === 3 ? 20 : 0 }
    : { t: t0 + (h + 1) * H, gateway: 'gw', model, windowS: H, ...idle });
  const recs = [...day('rate', { rate: 0, failRate: 0 }), ...day('count', { requests: 0, failed: 0 }),
    { t: t0 + H, gateway: 'gw', model: 'asleep', windowS: H, requests: 0, failed: 0 }];
  for (const model of ['rate', 'count']) {
    const m = availability(recs, { by: 'hour' }).models.find(x => x.model === model);
    assert.deepEqual(m.worst.map(w => w.t), [t0 + 3 * H], `${model}: only the hour that failed requests`);
    assert.equal(m.periods.length, 24);
    const idle = m.periods.filter(p => p.idle);
    assert.equal(idle.length, 12);
    for (const p of idle) assert.deepEqual([p.requests, p.availability, p.burnRate, p.budgetSpent], [0, null, null, 0]);
    assert.equal(m.periods.filter(p => !p.idle).every(p => Number.isFinite(p.availability) && Number.isFinite(p.burnRate)), true);
  }
  const all = availability(recs, { minRequests: 0 });
  assert.equal(all.models.some(x => x.model === 'asleep'), false, 'no requests at all: not judged, even with --min-requests 0');
  assert.deepEqual(all.lowVolume.map(x => x.model), ['asleep']);
  // the CLI's worst-hour lines name only the hour that failed requests, never "0 of 0 failed (burn null×)"
  const store = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'avail-idle-')), 'store');
  new DataStore(store).append('gateway', day('rate', { rate: 0, failRate: 0 }));
  const txt = spawnSync(process.execPath, [cli, 'availability', '--by', 'hour', '--store', store], { encoding: 'utf8' });
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, /met +99\.83% .*gw\/rate\n +\S+T\d\d:00 +98\.00% +20 of 1000 failed \(burn 4×\)\n*$/);
  assert.doesNotMatch(txt.stdout, /null|0 of 0/);
});

test('CLI: data import swissai (JSON lines and CSV), availability text and JSON, usage errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swissai-')), store = path.join(dir, 'store');
  const run = (...a) => spawnSync(process.execPath, [cli, ...a, '--store', store], { encoding: 'utf8' });
  const lines = [];
  for (let i = 0; i < 300; i++) lines.push(row25(T0 + i * 20, { error: i % 50 === 0 }));
  for (let i = 0; i < 5; i++) lines.push(row25(T0 + i, { model: 'Qwen/Qwen3-32Bb', error: true, dur: 0.05 }));
  fs.writeFileSync(path.join(dir, 'trace.jsonl'), lines.join('\n') + '\n');
  const imp = run('data', 'import', 'swissai', path.join(dir, 'trace.jsonl'));
  assert.equal(imp.status, 0, imp.stderr); assert.match(imp.stdout, /305 requests \(11 failed\) across 2 models/);
  fs.writeFileSync(path.join(dir, 'old.csv'), 'id,model,start_time,end_time,level\na,L,1734312593,1734312594,DEFAULT\nb,L,1734312600,,ERROR\n');
  const csv = spawnSync(process.execPath, [cli, 'data', 'import', 'swissai', path.join(dir, 'old.csv'), '--store', store, '--gateway', 'swissai-2024', '--window', '60', '--json'], { encoding: 'utf8' });
  assert.equal(csv.status, 0, csv.stderr); assert.equal(JSON.parse(csv.stdout).swissai.requests, 2);
  const txt = run('availability', '--min-requests', '100');
  assert.equal(txt.status, 0, txt.stderr);
  assert.match(txt.stdout, /BREACHED +98\.00% +300 requests +6 failed/);
  assert.match(txt.stdout, /Never served .*Qwen\/Qwen3-32Bb \(5\)/);
  const js = JSON.parse(run('availability', '--slo', '97', '--by', 'hour', '--json').stdout).availability;
  assert.equal(js.slo, 0.97); assert.equal(js.models[0].met, true); assert.equal(js.by, 'hour');
  assert.equal(run('availability', '--by', 'week').status, 1);
  assert.equal(run('availability', '--slo', 'high').status, 1);
  fs.writeFileSync(path.join(dir, 'empty.jsonl'), '\n');
  assert.notEqual(run('data', 'import', 'swissai', path.join(dir, 'empty.jsonl')).status, 0);
  const none = spawnSync(process.execPath, [cli, 'availability', '--store', path.join(dir, 'nothing')], { encoding: 'utf8' });
  assert.notEqual(none.status, 0); assert.match(none.stderr + none.stdout, /no gateway records/);
});
