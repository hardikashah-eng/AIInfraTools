// fleetops calibrate --now / --isl: a bare `--now` was `+true`, 1, so the profile and every calibration record said
// 1970-01-01T00:00:01Z; `--now 2026-12-01` was NaN, so generatedAt was null and the store dropped every record without
// a word; `--isl abc` sized at NaN tokens. All exit 0. Each is now a usage error (exit 2) before any fit or write.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = argv => spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8', timeout: 20000, killSignal: 'SIGKILL' });

// The MLPerf-style 8×H200 Llama 2 70B server run that calibrate.test.mjs uses, so `calibrate benchmarks` has one run.
const H200 = { t: 1, source: 'mlperf', submitter: 'NVIDIA', system: 'H200-SXM-141GBx8_TRT', gpu: 'H200', gpus: 8, model: 'llama2-70b-99', scenario: 'Server',
  qps: 114.24, samplesPerS: 113.04, tokPerS: 33071, oslMean: 292.6, ttftP50: 0.359, ttftP99: 0.938, tpotP50: 0.173, tpotP99: 0.182, ttftLimit: 2, tpotLimit: 0.2 };
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-cal-now-')), store = path.join(dir, 'store'), graph = path.join(dir, 'graph.json');
  new DataStore(store).append('benchmark', [H200]);
  fs.writeFileSync(graph, JSON.stringify({ nodes: [{ id: 'p', type: 'pool', cfg: { name: 'P' } }], edges: [] }));
  return { dir, store, graph, profile: path.join(dir, 'profile.json') };
}
const calibrationFiles = store => (fs.existsSync(path.join(store, 'calibration')) ? fs.readdirSync(path.join(store, 'calibration')) : []);

test('calibrateFlagError: --now takes epoch seconds and --isl tokens above 0; anything else names the flag and the value', async () => {
  const { calibrateFlagError } = await import('../tools/cmd/calibrate.mjs');
  assert.equal(typeof calibrateFlagError, 'function');
  for (const [o, re] of [
    [{ now: true }, /--now takes epoch seconds, such as 1795154400 \(no value\)/],
    [{ now: '2026-12-01' }, /--now takes epoch seconds.*got "2026-12-01"/],
    [{ now: 'abc' }, /--now .*got "abc"/],
    [{ now: '-5' }, /--now .*got "-5"/],
    [{ now: '' }, /--now .*got ""/],
    [{ isl: true }, /--isl takes the mean input length in tokens, above 0, such as 300 \(no value\)/],
    [{ isl: 'abc' }, /--isl .*got "abc"/],
    [{ isl: '0' }, /--isl .*got "0"/],
  ]) assert.match(calibrateFlagError(o) || '', re, JSON.stringify(o));
  for (const o of [{}, { now: '1795154400' }, { now: 1795154400 }, { now: '0' }, { isl: '300' }, { isl: 512.5, now: '1795154400.5' }]) assert.equal(calibrateFlagError(o), null, JSON.stringify(o));
});

test('calibrate benchmarks --now with no value or a date: exit 2, no profile, no calibration record (was exit 0 and 1970 or null)', () => {
  for (const v of [[], ['2026-12-01']]) {
    const { store, profile } = setup();
    const r = run(['calibrate', 'benchmarks', '--store', store, '--no-fleetscope', '--profile', profile, '--now', ...v, '--json']);
    assert.equal(r.status, 2, `--now ${v.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(JSON.parse(r.stdout).error, /^fleetops calibrate benchmarks: --now takes epoch seconds/);
    assert.equal(fs.existsSync(profile), false, 'no profile written');
    assert.deepEqual(calibrationFiles(store), [], 'no calibration record appended');
  }
});

test('calibrate serving and drift --now with no value: exit 2 before any fit (text mode says what --now takes)', () => {
  const { store, graph, profile } = setup();
  fs.writeFileSync(profile, JSON.stringify({ version: 1, fleetscope: {} }));
  for (const argv of [['serving', '--graph', graph], ['drift', '--graph', graph, '--profile', profile]]) {
    const r = run(['calibrate', ...argv, '--store', store, '--now']);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`error: fleetops calibrate ${argv[0]}: --now takes epoch seconds, such as 1795154400 \\(no value\\)`));
  }
  assert.equal(fs.existsSync(path.join(store, 'drift')), false, 'no drift record appended');
});

test('calibrate benchmarks --isl abc: exit 2, not "mean input NaN tokens" and Infinity GPUs', () => {
  const { store } = setup();
  const r = run(['calibrate', 'benchmarks', '--store', store, '--no-fleetscope', '--isl', 'abc']);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /NaN|Infinity/);
  assert.match(r.stderr, /--isl takes the mean input length in tokens, above 0, such as 300 \(got "abc"\)/);
});

test('calibrate benchmarks --now EPOCH still dates the profile and the record at that time', () => {
  const { store } = setup();
  const r = run(['calibrate', 'benchmarks', '--store', store, '--no-fleetscope', '--now', '1795154400', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.profile.generatedAt, 1795154400);
  assert.ok(out.records.length > 0 && out.records.every(x => x.t === 1795154400));
  assert.deepEqual(calibrationFiles(store), ['2026-11-20.jsonl']);   // 1795154400 is 2026-11-20T06:00:00Z
});
