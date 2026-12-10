// Saved queries: each one runs on the synthetic fleet and returns what the fleet is known to hold; parameters bind as
// typed values, never as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { run } from '../src/query/engine.mjs';
import { parse, bind } from '../src/query/parse.mjs';
import { SAVED, savedTree, listSaved, paramsFrom } from '../src/query/saved.mjs';
import { loadExample, EXAMPLE_T0 } from '../src/query/example.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'fleetops.mjs');
const T0 = EXAMPLE_T0;
let shared;
const fleet = () => { if (!shared) { shared = new DataStore(fs.mkdtempSync(path.join(os.tmpdir(), 'fq-sav-'))); loadExample(shared); } return shared; };
const saved = (name, params) => run(fleet(), savedTree(name, params));
const pick = (rows, ...cols) => rows.map(r => cols.map(c => r[c]));

test('every saved query parses, binds its defaults and is checked', () => {
  assert.ok(SAVED.length >= 12);
  for (const s of SAVED) {
    const required = Object.entries(s.params).filter(([, p]) => p.required).map(([k]) => k);
    const tree = savedTree(s.name, Object.fromEntries(required.map(k => [k, 'x'])));
    assert.equal(JSON.stringify(tree).includes('"param"'), false, `${s.name}: every parameter is bound`);
    assert.ok(s.description.length > 20);
  }
  assert.deepEqual(listSaved().map(s => s.name), SAVED.map(s => s.name));
  assert.ok(!listSaved()[0].text.includes('\n'));
});

test('critical_findings, gpu_faults_by_node, xid_timeline', () => {
  const f = saved('critical_findings');
  assert.deepEqual(pick(f.rows, 'severity', 'command', 'entity.type', 'entity.id'), [['critical', 'fleetops impact', 'gpu', 'sd-gpu-01/0'], ['high', 'fleetops qos', 'pool', 'chat-70b']]);
  assert.ok(f.rows[0].action.startsWith('checkpoint and requeue batch-x'));
  const n = saved('gpu_faults_by_node');
  assert.deepEqual(pick(n.rows, 'node', 'faults', 'codes', 'last'), [['sd-gpu-01', 3, 2, T0 + 5400], ['lost-node', 1, 1, T0 + 3300]]);
  const x = saved('xid_timeline');
  assert.deepEqual(pick(x.rows, 'code', 'h.pod', 'h.certainty'), [['XID 13', 'chat-neo', 'observed'], ['XID 79', 'chat-a', 'observed'], ['XID 31', 'train-n', 'inferred'],
    ['XID 94', null, 'unknown'], ['XID 63', 'embed-mig', 'observed'], ['XID 79', null, 'unknown'], ['XID 79', 'batch-x', 'observed'], ['XID 48', 'batch-x', 'observed']]);
  assert.equal(x.columns.find(c => c.name === 't').time, true);
});

test('gpu_blast_radius: the holder at each fault, and all of its GPUs', () => {
  const r = saved('gpu_blast_radius', { node: 'sd-gpu-01', gpu: '0' });
  assert.deepEqual(pick(r.rows, 't', 'code', 'h.pod', 'g.gpu'), [[T0 + 1800, 'XID 79', 'chat-a', '0'], [T0 + 1800, 'XID 79', 'chat-a', '1'], [T0 + 3600, 'XID 79', 'batch-x', '0'], [T0 + 5400, 'XID 48', 'batch-x', '0']]);
  assert.equal(saved('gpu_blast_radius', { node: 'sd-gpu-01', gpu: 3 }).rows.length, 0, 'no fault on GPU 3; a number binds as text and still compares');
  assert.throws(() => savedTree('gpu_blast_radius', { node: 'sd-gpu-01' }), /missing parameter "gpu"/);
});

test('hottest_gpus, pools_over_ttft, flow_shed_by_band, kv_tier_pressure', () => {
  const h = saved('hottest_gpus');
  assert.equal(h.rows.length, 7, 'the GPU with no temperature is not ranked (unknown is not 0 °C)');
  assert.deepEqual(h.rows[0], { node: 'sd-gpu-01', gpu: '3', hottest_c: 76, samples: 6 });
  assert.equal(saved('hottest_gpus', { min_c: '75' }).rows.length, 2);
  assert.equal(saved('hottest_gpus', { limit: 1 }).rows.length, 1);
  const p = saved('pools_over_ttft');
  assert.deepEqual(p.rows, [{ pool: 'chat-70b', windows_over: 4, worst_ttft_p99_s: 3.8, first: T0 + 3000, last: T0 + 3900 },
    { pool: 'docs-us', windows_over: 5, worst_ttft_p99_s: 2.85, first: T0 + 7800, last: T0 + 9000 }, { pool: 'chat-eu', windows_over: 5, worst_ttft_p99_s: 2.73, first: T0 + 5400, last: T0 + 6600 }]);
  assert.deepEqual(saved('pools_over_ttft', { target_s: 10 }).rows, []);
  const f = saved('flow_shed_by_band');
  assert.deepEqual(pick(f.rows, 'priority', 'arrivals', 'shed', 'shed_share', 'worst_wait_p99_s'), [['10', 4000, 900, 0.225, 1.5], ['0', 4000, 0, 0, 0.05]]);
  const k = saved('kv_tier_pressure');
  assert.deepEqual(pick(k.rows, 'tier', 'evictions'), [['dram', 160], ['ssd', null]]);
  assert.ok(Math.abs(k.rows[0].peak_used - 0.96) < 1e-9);
});

test('slow_request_stages, gateway_spend_by_model, failed_jobs_by_cause, noisy_ports', () => {
  const s = saved('slow_request_stages');
  assert.deepEqual(pick(s.rows, 'traceId', 'ttft', 'stages.queue', 'stages.prefill'), [['tr-3', 3.4, 2.8, 0.5], ['tr-2', 2.9, 2.4, 0.4], ['tr-eu-6', 2.3, 1.95, 0.25], ['tr-eu-5', 1.9, 1.55, 0.25]]);
  const g = saved('gateway_spend_by_model');
  assert.deepEqual(pick(g.rows, 'model', 'spend_usd', 'windows'), [['gpt-5', 170, 4], ['claude-sonnet', 120, 4], ['llama-3.3-70b', 0, 4]]);
  assert.equal(g.columns.find(c => c.name === 'spend_usd').unit, 'USD');
  const j = saved('failed_jobs_by_cause');
  assert.deepEqual(pick(j.rows, 'status', 'cause', 'jobs', 'gpus'), [['failed', 'app', 2, 2], ['failed', 'device', 1, 2], ['timeout', 'infra', 1, 4]]);
  const n = saved('noisy_ports');
  assert.deepEqual(n.rows, [{ switch: 'leaf-1', port: '2', symbol_errors: 900, link_downs: 2, rcv_errors: 0, samples: 2 }, { switch: 'leaf-1', port: '3', symbol_errors: 0, link_downs: 0, rcv_errors: 40, samples: 2 }]);
});

test('parameters are typed values, never text in the query', () => {
  const evil = 'sd-gpu-01" OR node != "x';
  const t = savedTree('gpu_blast_radius', { node: evil, gpu: '0' });
  assert.deepEqual(t.stages[1].where.args[0].args[1], { lit: evil });
  assert.equal(run(fleet(), t).rows.length, 0);
  assert.throws(() => savedTree('hottest_gpus', { min_c: 'hot' }), /takes a number/);
  assert.throws(() => savedTree('hottest_gpus', { since: '1 week' }), /not a duration/);
  assert.throws(() => savedTree('hottest_gpus', { nope: 1 }), /unknown parameter "nope"/);
  assert.throws(() => savedTree('hottest_gpus', { min_c: { $gt: 1 } }), /takes a number/);
  assert.throws(() => savedTree('gpu_blast_radius', { node: ['a'], gpu: '0' }), /takes text/);
  assert.throws(() => savedTree('nope'), /no saved query "nope"/);
  assert.throws(() => savedTree('__proto__'), /no saved query/);
  assert.throws(() => parse('FROM log | WHERE node = $node'), /parameters belong to saved queries/);
  assert.throws(() => bind(parse('FROM log | WHERE node = $other', { params: true }), {}, { node: { type: 'string' } }), /\$other is not a parameter/);
  assert.deepEqual({ ...paramsFrom(['a=1', 'b=x=y']) }, { a: '1', b: 'x=y' });
  assert.throws(() => paramsFrom(['=1']), /name=value/);
});

test('CLI: query saved, run NAME --param, demo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fq-sav-cli-'));
  const cli = (...a) => spawnSync(process.execPath, [CLI, 'query', ...a, '--store', dir], { encoding: 'utf8' });
  const d = cli('demo', '--json');
  assert.equal(d.status, 0, d.stderr);
  assert.deepEqual(JSON.parse(d.stdout).demo.runs.map(r => [r.name, r.result.rows.length]), [['xid_timeline', 8], ['gpu_blast_radius', 4], ['pools_over_ttft', 3]]);
  const r = cli('run', 'gpu_blast_radius', '--param', 'node=sd-gpu-01', '--param', 'gpu=0', '--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).query.rows.length, 4);
  assert.match(cli('run', 'gpu_blast_radius', '--param', 'node=sd-gpu-01').stderr, /missing parameter "gpu"/);
  assert.match(cli('run', 'hottest_gpus', '--query', 'FROM log').stderr, /not both/);
  assert.match(cli('run', '--query', 'FROM log', '--param', 'a=1').stderr, /--param goes with a saved query/);
  const l = cli('saved', '--json');
  assert.equal(JSON.parse(l.stdout).saved.length, SAVED.length);
  assert.match(cli('demo').stdout, /2026-12-01T00:30:00Z\s+XID 79/);
});
