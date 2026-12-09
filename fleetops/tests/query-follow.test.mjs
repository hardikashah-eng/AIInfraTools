// FOLLOW on the synthetic fleet: each planted case resolves the way a person who knows the fleet would resolve it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataStore } from '../src/store.mjs';
import { parse } from '../src/query/parse.mjs';
import { run } from '../src/query/engine.mjs';
import { identityIndex, deviceKeys, activeWorkloads, isUuid } from '../src/identity.mjs';
import * as Impact from '../src/impact.mjs';
import { loadExample, EXAMPLE_T0 } from '../src/query/example.mjs';

let shared;
const fleet = () => { if (!shared) { shared = new DataStore(fs.mkdtempSync(path.join(os.tmpdir(), 'fq-fol-'))); loadExample(shared); } return shared; };
const q = (text, opts) => run(fleet(), parse(text), opts);
const T0 = EXAMPLE_T0, H = 3600;

test('identity lives in one module; impact re-exports it (its own tests are the parity check)', () => {
  assert.equal(Impact.identityIndex, identityIndex);
  const idx = identityIndex(fleet(), { at: T0 });
  assert.deepEqual(idx.byUuid.get('MIG-sd01-2-a'), { node: 'sd-gpu-01', gpu: '2', uuid: 'GPU-sd01-2', mig: 'MIG-sd01-2-a', profile: '1g.10gb' });
  assert.deepEqual(deviceKeys({ devices: [{ uuid: 'GPU-neo01-0' }] }, idx), ['neo-gpu-01/0']);
  assert.ok(isUuid('GPU-sd01-0') === false && isUuid('GPU-0a1b2c3d-1111'), 'UUIDs are hex');
  assert.ok(activeWorkloads(fleet(), idx, { at: T0 + 10, lookbackS: 600 }).some(w => w.pod === 'chat-a'));
});

test('holder: before, at and after a reschedule; the same index on another node; PCI and UUID', () => {
  const r = q(`FROM log AS l | BETWEEN ${T0} AND ${T0 + 6000} | WHERE l.code IN ("XID 79", "XID 48", "XID 13") | FOLLOW holder AS h | SELECT l.t, l.node, l.code, h.pod, h.gpu, h.certainty | SORT l.t, l.node`);
  assert.deepEqual(r.rows.map(x => [x['l.t'] - T0, x['l.node'], x['l.code'], x['h.pod'], x['h.gpu'], x['h.certainty']]), [
    [1800, 'neo-gpu-01', 'XID 13', 'chat-neo', '0', 'observed'],    // same index and PCI as sd-gpu-01/0, another GPU
    [1800, 'sd-gpu-01', 'XID 79', 'chat-a', '0', 'observed'],       // by PCI address, before the move
    [3300, 'lost-node', 'XID 79', null, '0', 'unknown'],             // no inventory, no placement
    [3600, 'sd-gpu-01', 'XID 79', 'batch-x', '0', 'observed'],      // at the boundary: chat-a's end is exclusive
    [5400, 'sd-gpu-01', 'XID 48', 'batch-x', '0', 'observed'],      // by UUID, after the move
  ]);
});

test('holder: MIG slice (shared), node-level placement (inferred), two claimants (unknown, listed, not chosen)', () => {
  const r = q(`FROM log | SINCE 1d | WHERE code IN ("XID 63", "XID 31", "XID 94") | FOLLOW holder AS h | SORT t`, { at: T0 + 6000 });
  const by = Object.fromEntries(r.rows.map(x => [x.code, x.h]));
  assert.equal(by['XID 31'].pod, 'train-n');
  assert.equal(by['XID 31'].certainty, 'inferred');
  assert.match(by['XID 31'].via, /does not name its GPUs/);
  assert.equal(by['XID 63'].pod, 'embed-mig');
  assert.equal(by['XID 63'].gpu, '2');
  assert.equal(by['XID 63'].mig, 'MIG-sd01-2-a');
  assert.equal(by['XID 63'].shared, true);
  assert.equal(by['XID 63'].certainty, 'observed');
  assert.equal(by['XID 94'].certainty, 'unknown');
  assert.equal(by['XID 94'].pod, undefined, 'never picks one');
  assert.deepEqual(by['XID 94'].candidates, ['dup-a', 'dup-b']);
  assert.match(r.warnings.join(' '), /1 row\(s\) matched more than one candidate/);
});

test('gpus fans out; summing root fields after it is refused, counting rows is fine', () => {
  const r = q('FROM placement AS p | SINCE 1d | WHERE p.pod IN ("chat-a", "chat-neo", "embed-mig", "train-n") | FOLLOW gpus AS g | SELECT p.pod, g.node, g.gpu, g.shared, g.certainty | SORT p.pod, g.gpu', { at: T0 + 2 * H });
  assert.deepEqual(r.rows.map(x => [x['p.pod'], x['g.node'], x['g.gpu'], x['g.shared'], x['g.certainty']]), [
    ['chat-a', 'sd-gpu-01', '0', null, 'observed'], ['chat-a', 'sd-gpu-01', '1', null, 'observed'],
    ['chat-neo', 'neo-gpu-01', '0', null, 'observed'],
    ['embed-mig', 'sd-gpu-01', '2', true, 'observed'],
    ['train-n', 'sd-gpu-02', null, null, 'unknown'],
  ]);
  assert.match(r.grain, /once per row FOLLOW gpus returned/);
  assert.throws(() => q('FROM placement AS p | SINCE 1d | FOLLOW gpus AS g | SUMMARIZE n = sum(p.gpuCount)'), /each placement row now appears once per followed row/);
  assert.throws(() => q('FROM job AS j | SINCE 1d | FOLLOW gpus AS g | SUMMARIZE n = avg(j.gpus)'), /appears once per followed row/);
  const ok = q('FROM placement AS p | SINCE 1d | FOLLOW gpus AS g | SUMMARIZE pods = count_distinct(p.pod), gpus = count() BY g.node | SORT g.node', { at: T0 + 2 * H });
  assert.deepEqual(ok.rows.find(x => x['g.node'] === 'sd-gpu-01'), { 'g.node': 'sd-gpu-01', pods: 4, gpus: 6 });
  // summing a field of the followed rows themselves is not a double count
  assert.doesNotThrow(() => q('FROM placement AS p | SINCE 1d | FOLLOW gpus AS g | SUMMARIZE n = count(g.gpu)'));
});

test('gpus from a job row, and chained from a holder: the placements active at the row\'s time', () => {
  const r = q('FROM job | SINCE 1d | WHERE job = "batch-x" | FOLLOW gpus AS g | SELECT job, g.certainty, g.via');
  assert.deepEqual(r.rows, [{ job: 'batch-x', 'g.certainty': 'unknown', 'g.via': 'no placement for it at this time' }], 'the job record is written at its end, when batch-x holds nothing: kept, unknown');
  // blast radius: a fault on one GPU → its holder → every GPU the holder has
  const s = q(`FROM log | BETWEEN ${T0 + 1800} AND ${T0 + 1801} | WHERE node = "sd-gpu-01" | FOLLOW holder AS h | FOLLOW gpus AS g | SELECT code, h.pod, g.gpu, g.via | SORT g.gpu`);
  assert.deepEqual(s.rows.map(x => [x['h.pod'], x['g.gpu']]), [['chat-a', '0'], ['chat-a', '1']]);
  assert.match(s.rows[0]['g.via'], /^from h: placement devices/);
  // and its pool's serving window at that moment
  const p = q(`FROM log | BETWEEN ${T0 + 1800} AND ${T0 + 1801} | WHERE node = "sd-gpu-01" | FOLLOW holder AS h | FOLLOW pool AS s | SELECT h.pool, s.ttftP99, s.via`);
  assert.deepEqual(p.rows.map(x => [x['h.pool'], x['s.ttftP99']]), [['chat-70b', 0.6]]);
});

test('node and pool: inventory at the time; the pool\'s latest window within the hour', () => {
  const n = q('FROM log | SINCE 1d | WHERE code = "XID 48" | FOLLOW node AS n | SELECT node, n.site, n.sku, n.versions, n.certainty', { at: T0 + 6000 });
  assert.deepEqual(n.rows, [{ node: 'sd-gpu-01', 'n.site': 'sd', 'n.sku': 'NVIDIA H100 80GB HBM3', 'n.versions': { driver: '580.95.05', cuda: '13.0' }, 'n.certainty': 'observed' }]);
  const lost = q('FROM log | SINCE 1d | WHERE node = "lost-node" | FOLLOW node AS n | SELECT n.certainty, n.via', { at: T0 + 6000 });
  assert.deepEqual(lost.rows, [{ 'n.certainty': 'unknown', 'n.via': 'no inventory for lost-node' }]);
  const p = q('FROM request AS r | SINCE 1d | WHERE r.traceId = "tr-3" | FOLLOW pool AS s | SELECT r.ttft, s.ttftP99, s.queued, s.certainty');
  assert.deepEqual(p.rows, [{ 'r.ttft': 3.4, 's.ttftP99': 3.5, 's.queued': 30, 's.certainty': 'observed' }]);
  const none = q('FROM log | SINCE 1d | FOLLOW pool AS s | SUMMARIZE n = count() BY s.certainty', { at: T0 + 6000 });
  assert.deepEqual(none.rows, [{ 's.certainty': 'unknown', n: 8 }]);
  // a placement before any inventory for its node: the earliest inventory after it, inferred
  const s = new DataStore(fs.mkdtempSync(path.join(os.tmpdir(), 'fq-fol2-')));
  s.append('inventory', [{ t: T0 + 100, node: 'x', gpus: [{ gpu: '0', uuid: 'GPU-aaaa-bbbb-cccc' }] }]);
  s.append('log', [{ t: T0, node: 'x', gpuUuid: 'GPU-aaaa-bbbb-cccc', code: 'XID 79', class: 'bus', severity: 'hard' }]);
  s.append('placement', [{ t: T0 - 10, job: 'j', pod: 'p', start: T0 - 10, devices: [{ node: 'x', gpu: '0' }] }]);
  const r = run(s, parse('FROM log | SINCE 1h | FOLLOW holder AS h | FOLLOW node AS n | SELECT h.pod, h.certainty, n.certainty'));
  assert.deepEqual(r.rows, [{ 'h.pod': 'p', 'h.certainty': 'inferred', 'n.certainty': 'inferred' }]);
});

test('FOLLOW errors: unknown relation, alias reuse, after SUMMARIZE; follow lookups count against the scan budget', () => {
  assert.throws(() => q('FROM log | FOLLOW owner AS o'), /no relation "owner": one of holder, gpus, node, pool/);
  assert.throws(() => q('FROM log AS l | FOLLOW holder AS l'), /already in use/);
  assert.throws(() => q('FROM log | SUMMARIZE n = count() | FOLLOW holder AS h'), /FOLLOW comes before SUMMARIZE and SELECT/);
  assert.throws(() => q('FROM log | SINCE 1d | FOLLOW holder AS h', { maxScan: 10 }), /scanned more than 10/);
});
