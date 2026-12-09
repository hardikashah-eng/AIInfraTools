import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as C from '../src/adapters/custom.mjs';
import { openStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), EX = path.join(here, '..', 'examples', 'custom'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const map = t => { const m = C.loadMapping(t); assert.ok(m.mapping, JSON.stringify(m.errors)); return m.mapping; };

test('JSON: nested paths, types, scale, value maps, defaults, where, ISO and millisecond times', () => {
  const m = map(fs.readFileSync(path.join(EX, 'ufm-ports.map.yaml'), 'utf8'));
  const x = C.mapRecords(fs.readFileSync(path.join(EX, 'ufm-ports.example.json'), 'utf8'), m);
  assert.equal(x.rows, 3);
  assert.deepEqual(x.rejected, []);
  assert.deepEqual(x.records, [
    { switch: 'leaf-03', port: 17, peer: 'gpu-node-12', t: 1796752800, symbolErrors: 1204, linkDowned: 1, xmitWait: 5550, rxBytes: 2097152, state: 'up', source: 'ufm-export' },
    { switch: 'leaf-03', port: 18, peer: 'gpu-node-13', t: 1796752800, symbolErrors: 0, linkDowned: 0, xmitWait: 12, state: 'down', source: 'ufm-export' },
  ]);
});

test('CSV with quoted fields and a constant; rows missing a required field are rejected with the reason; --t fills t', () => {
  const m = map(JSON.stringify({ kind: 'storage', fields: { target: 'Volume', node: 'Host', latMs: { from: 'p99 (ms)', type: 'number' }, bytes: { from: 'Read GB', type: 'number', scale: 1e9 }, site: { value: 'dc-west' } } }));
  const csv = 'Volume,Host,p99 (ms),Read GB\n"vast-01, tier a",gpu-node-1,"1,250",2\n,gpu-node-2,3,1\r\nvast-02,gpu-node-3,4,0.5\n';
  const x = C.mapRecords(csv, m, { t: 100, file: 'export.csv' });
  assert.deepEqual(x.records.map(r => [r.target, r.node, r.latMs, r.bytes, r.site, r.t, r.source]), [
    ['vast-01, tier a', 'gpu-node-1', 1250, 2e9, 'dc-west', 100, 'custom'],
    ['vast-02', 'gpu-node-3', 4, 5e8, 'dc-west', 100, 'custom'],
  ]);
  assert.deepEqual(x.rejected, [{ row: 2, errors: ['target is required'] }]);
});

test('JSON lines and a top-level object with one array; `in` filters', () => {
  const m = map('kind: change\nfields:\n  kind: { value: config }\n  target: svc\n  t: { from: at, type: time }\nwhere: { field: env, in: [prod, staging] }');
  const jl = '{"svc":"router","at":1700000000,"env":"prod"}\n{"svc":"epp","at":1700000001,"env":"dev"}\n';
  assert.deepEqual(C.mapRecords(jl, m, { file: 'x.jsonl' }).records.map(r => r.target), ['router']);
  const doc = JSON.stringify({ meta: { n: 2 }, items: [{ svc: 'a', at: 1, env: 'staging' }, { svc: 'b', at: 2, env: 'prod' }] });
  assert.deepEqual(C.mapRecords(doc, m).records.map(r => [r.target, r.t]), [['a', 1], ['b', 2]]);
});

test('Prometheus text: one record per label set, metrics become fields, unmapped metrics and unlabeled series are skipped', () => {
  const m = map(fs.readFileSync(path.join(EX, 'roce-prom.map.yaml'), 'utf8'));
  const text = '# TYPE roce_pfc_pause_rx_total counter\nroce_pfc_pause_rx_total{instance="sw1",ifindex="3"} 40\nroce_ecn_marked_total{instance="sw1",ifindex="3"} 7\n'
    + 'roce_cnp_sent_total{instance="sw1",ifindex="4"} 2\nroce_cnp_sent_total{instance="sw1"} 9\nnode_load1{instance="sw1",ifindex="3"} 1\n';
  assert.deepEqual(C.mapRecords(text, m, { t: 5 }).records, [
    { switch: 'sw1', port: 3, pfcPause: 40, ecnMarked: 7, t: 5, source: 'roce-exporter' },
    { switch: 'sw1', port: 4, cnpSent: 2, t: 5, source: 'roce-exporter' },
  ]);
});

test('a bad mapping says what is wrong', () => {
  assert.match(C.loadMapping('kind: nope\nfields: { a: b }').errors[0], /kind "nope" is not a record kind/);
  assert.deepEqual(C.loadMapping('kind: port\nfields:\n  switch: sw').errors, ['port needs port: map it in fields']);
  assert.match(C.loadMapping('kind: port\nformat: xml\nfields: { switch: a, port: b }').errors.join(), /format "xml"/);
  assert.match(C.loadMapping('kind: port\nfields:\n  switch: a\n  port: { type: number }').errors.join(), /fields.port: give a source path/);
  assert.match(C.loadMapping('kind: port\nfields:\n  switch: a\n  port: { from: b, type: int }').errors.join(), /type "int"/);
  assert.match(C.loadMapping('kind: port\nmetrics: {}\nlabels: { switch: a }').errors.join(), /prometheus needs metrics/);
  assert.throws(() => C.mapRecords('{"data":{}}', map('kind: port\nrecords: data.ports\nfields: { switch: a, port: b }')), /records: "data.ports" is not an array/);
});

test('CLI: --dry-run stores nothing and previews; the import stores records RCA reads; no --map is an error', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-custom-')), 's');
  const args = ['data', 'import', 'custom', path.join(EX, 'ufm-ports.example.json'), '--map', path.join(EX, 'ufm-ports.map.yaml'), '--store', dir];
  const dry = run([...args, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /port: 2 would be written, 0 rejected \(dry run: nothing stored\)/);
  assert.match(dry.stdout, /"switch":"leaf-03","port":17/);
  assert.equal((await openStore(dir)).query('port', {}).length, 0);
  const im = run([...args, '--json']);
  assert.equal(im.status, 0, im.stderr);
  assert.equal(JSON.parse(im.stdout).imported.port.written, 2);
  assert.deepEqual((await openStore(dir)).query('port', {}).map(r => [r.switch, r.port, r.source]), [['leaf-03', 17, 'ufm-export'], ['leaf-03', 18, 'ufm-export']]);
  const again = run([...args, '--json']);
  assert.equal(JSON.parse(again.stdout).imported.port.skipped, 2);
  const none = run(['data', 'import', 'custom', path.join(EX, 'ufm-ports.example.json'), '--store', dir]);
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /custom needs --map/);
  const bad = path.join(path.dirname(dir), 'bad.yaml'); fs.writeFileSync(bad, 'kind: port\nfields: { switch: a }\n');
  assert.match(run(['data', 'import', 'custom', path.join(EX, 'ufm-ports.example.json'), '--map', bad, '--store', dir]).stderr, /port needs port/);
});
