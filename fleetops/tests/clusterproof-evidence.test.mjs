// ClusterProof evidence bundles (format v0): records on NVIDIA, AMD and Intel Gaudi nodes, chained like gpu-health's
// audit log; every way of tampering is caught by `fleetops proof verify`, from the bundle alone.
// fixtures/clusterproof-evidence/bundle is pinned: rebuilding it from fixtures/clusterproof-evidence/src with the
// commands below must give the same bytes, so a change to the format (canonical JSON, hashing, fields) fails here.
// The raw files and every measurement in them are synthetic, written for these tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addRecord, checkRecord, verifyBundle, API, KIND, sha256 } from '../src/clusterproof/evidence.mjs';
import { canonical, hashOf } from '../../gpu-health/src/audit.mjs';
import { runArgv } from '../../mcp/catalog.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FIX = path.join(here, 'fixtures', 'clusterproof-evidence');
const SRC = path.join(FIX, 'src'), GOLDEN = path.join(FIX, 'bundle'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = (a, cwd) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', cwd });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cp-evidence-'));
const HEAD = 'c374d035322eaf23ce20f4bee2a74abc87b47ac444610e971c4fa67f673c78b1';

// the golden bundle: one record per vendor and kind of check (synthetic)
const STEPS = [
  ['--type', 'diag', '--cluster', 'neo-east', '--node', 'h100-01', '--vendor', 'nvidia', '--sku', 'H100', '--tool', 'dcgmi diag', '--tool-version', '4.2.3', '--command', 'dcgmi diag -r 3', '--verdict', 'pass', '--t', '2026-12-20T10:00:00Z', '--raw', 'dcgmi-diag-r3.txt'],
  ['--type', 'burn-in', '--cluster', 'neo-east', '--node', 'mi300x-01', '--device', '2', '--vendor', 'amd', '--sku', 'MI300X', '--tool', 'rvs', '--tool-version', '6.3.0', '--command', 'rvs -c gst_single.conf', '--verdict', 'fail', '--measure', 'gflops=81000:GFLOPS', '--t', '2026-12-20T12:00:00Z', '--raw', 'rvs-gst.txt', '--by', 'ops@neo-east'],
  ['--type', 'inventory', '--cluster', 'neo-east', '--node', 'gaudi3-01', '--vendor', 'gaudi', '--sku', 'Gaudi3', '--tool', 'hl-smi', '--verdict', 'info', '--t', '2026-12-20T13:00:00Z', '--raw', 'hl-smi-q.txt'],
  ['--type', 'collective', '--cluster', 'neo-east', '--nodes', 'h100-01,h100-02', '--vendor', 'nvidia', '--sku', 'H100', '--tool', 'nccl-tests', '--command', 'all_reduce_perf -b 8 -e 8G -f 2 -g 1', '--verdict', 'pass', '--measure', 'busbw=350:GB/s', '--t', '2026-12-20T14:00:00Z', '--raw', 'all_reduce_perf.txt'],
];
function build(dir) {
  for (const s of STEPS) { const r = run(['proof', 'add', dir, ...s], SRC); assert.equal(r.status, 0, r.stderr); }
  return dir;
}
const copy = () => { const d = path.join(tmp(), 'b'); fs.cpSync(GOLDEN, d, { recursive: true }); return d; };
const lines = d => fs.readFileSync(path.join(d, 'evidence.jsonl'), 'utf8').split('\n').filter(Boolean);
const write = (d, ls) => fs.writeFileSync(path.join(d, 'evidence.jsonl'), ls.map(l => l + '\n').join(''));
const codes = r => r.problems.map(p => p.code);

test('the golden bundle: NVIDIA, AMD and Gaudi records verify, with the pinned head', () => {
  const r = verifyBundle(GOLDEN, { head: HEAD });
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.equal(r.records, 4);
  assert.equal(r.head, HEAD);
  assert.deepEqual(r.vendors, ['amd', 'gaudi', 'nvidia']);
  assert.deepEqual(r.byType, { diag: 1, 'burn-in': 1, inventory: 1, collective: 1 });
  assert.deepEqual(r.byVerdict, { pass: 2, fail: 1, info: 1 });
  assert.equal(r.nodes, 4);
  assert.equal(r.artifacts, 4);
  assert.equal(r.unreferenced, 0);
  // a reviewer re-checks the failed burn-in from the bundle alone: the record, then its raw output by digest
  const burn = JSON.parse(lines(GOLDEN)[1]);
  assert.deepEqual([burn.type, burn.verdict, burn.subject.device, burn.measurements.gflops.unit], ['burn-in', 'fail', '2', 'GFLOPS']);
  const raw = fs.readFileSync(path.join(GOLDEN, 'raw', burn.artifacts[0].sha256), 'utf8');
  assert.match(raw, /\[GPU:2\] pass: FALSE/);
});

test('rebuilding the golden bundle with proof add gives the same bytes (format v0 is pinned)', () => {
  const d = build(path.join(tmp(), 'b'));
  assert.equal(fs.readFileSync(path.join(d, 'evidence.jsonl'), 'utf8'), fs.readFileSync(path.join(GOLDEN, 'evidence.jsonl'), 'utf8'));
  assert.deepEqual(fs.readdirSync(path.join(d, 'raw')).sort(), fs.readdirSync(path.join(GOLDEN, 'raw')).sort());
  // each line is the canonical form: keys sorted, no whitespace (RFC 8785 for these values)
  for (const l of lines(d)) { const r = JSON.parse(l); assert.equal(canonical(r), l); assert.equal(hashOf(r.prev, r), r.hash); }
  assert.equal(JSON.parse(lines(d)[0]).prev, sha256(''));
});

test('tampering: each change is found, with its line and kind', () => {
  // an edited value (a better bandwidth)
  let d = copy(), ls = lines(d);
  write(d, ls.map((l, i) => (i === 3 ? l.replace('"value":350', '"value":391') : l)));
  assert.deepEqual(codes(verifyBundle(d)), ['hash']);
  assert.equal(verifyBundle(d).problems[0].line, 4);
  // an edit whose hash was recomputed: the next record's prev no longer matches
  d = copy(); ls = lines(d);
  const r1 = JSON.parse(ls[1]); r1.verdict = 'pass'; r1.hash = hashOf(r1.prev, r1); ls[1] = canonical(r1); write(d, ls);
  assert.deepEqual(codes(verifyBundle(d)), ['prev']);
  assert.equal(verifyBundle(d).problems[0].line, 3);
  // a removed record (the failed burn-in)
  d = copy(); ls = lines(d); write(d, [ls[0], ls[2], ls[3]]);
  assert.deepEqual(codes(verifyBundle(d)), ['seq', 'prev', 'seq']);
  // two records swapped
  d = copy(); ls = lines(d); write(d, [ls[0], ls[2], ls[1], ls[3]]);
  assert.ok(codes(verifyBundle(d)).includes('prev') && codes(verifyBundle(d)).includes('seq'));
  // the last record cut off: the chain is valid, the published head is not in it
  d = copy(); ls = lines(d); write(d, ls.slice(0, 3));
  assert.deepEqual(codes(verifyBundle(d)), []);
  assert.deepEqual(codes(verifyBundle(d, { head: HEAD })), ['head']);
  // a raw file changed, and one removed
  d = copy(); const a = JSON.parse(lines(d)[1]).artifacts[0].sha256;
  fs.appendFileSync(path.join(d, 'raw', a), '[RESULT] [gst] [GPU:2] pass: TRUE\n');
  assert.deepEqual(codes(verifyBundle(d)), ['artifact-changed']);
  fs.rmSync(path.join(d, 'raw', a));
  assert.deepEqual(codes(verifyBundle(d)), ['artifact-missing']);
  // cut mid-write
  d = copy(); fs.writeFileSync(path.join(d, 'evidence.jsonl'), fs.readFileSync(path.join(GOLDEN, 'evidence.jsonl'), 'utf8').slice(0, -40));
  assert.deepEqual(codes(verifyBundle(d)), ['not-json', 'cut']);
  // no bundle
  assert.deepEqual(codes(verifyBundle(path.join(tmp(), 'none'))), ['no-bundle']);
});

test('records: every field is checked, unknown fields are errors', () => {
  const ok = { apiVersion: API, kind: KIND, t: '2026-12-20T10:00:00Z', type: 'diag', verdict: 'pass', subject: { cluster: 'c', node: 'n1', vendor: 'sambanova', sku: 'SN40L' }, tool: { name: 'snfm' } };
  assert.deepEqual(checkRecord(ok), []);
  const bad = (patch, p) => { const r = structuredClone(ok); patch(r); const e = checkRecord(r); assert.ok(e.some(x => x.path === p), `${p}: ${JSON.stringify(e)}`); };
  bad(r => { r.extra = 1; }, 'extra');
  bad(r => { r.apiVersion = 'clusterproof.aiinfratools/v1'; }, 'apiVersion');
  bad(r => { r.t = '2026-12-20 10:00'; }, 't');
  bad(r => { r.t = 1766224800; }, 't');
  bad(r => { r.type = 'benchmark'; }, 'type');
  bad(r => { r.verdict = 'ok'; }, 'verdict');
  bad(r => { delete r.subject.node; }, 'subject.node');
  bad(r => { r.subject.nodes = ['a', 'b']; }, 'subject');
  bad(r => { r.type = 'collective'; delete r.subject.node; r.subject.nodes = ['a']; }, 'subject.nodes');
  bad(r => { r.type = 'note'; delete r.subject.node; r.subject.device = '0'; }, 'subject.device');
  bad(r => { r.subject.vendor = 'intel'; }, 'subject.vendor');
  bad(r => { r.subject.rack = 'r1'; }, 'subject.rack');
  bad(r => { delete r.tool; }, 'tool');
  bad(r => { r.tool.flags = '-r 3'; }, 'tool.flags');
  bad(r => { r.measurements = { busbw: 350 }; }, 'measurements.busbw');
  bad(r => { r.measurements = { busbw: { value: 'fast', unit: 'GB/s' } }; }, 'measurements.busbw');
  bad(r => { r.measurements = { '1x': { value: 1, unit: 'x' } }; }, 'measurements.1x');
  bad(r => { r.artifacts = [{ name: '../etc/passwd', sha256: 'a'.repeat(64), bytes: 1 }]; }, 'artifacts[0]');
  bad(r => { r.artifacts = [{ name: 'x', sha256: 'A'.repeat(64), bytes: 1 }]; }, 'artifacts[0]');
  // a note needs no tool and no node
  assert.deepEqual(checkRecord({ apiVersion: API, kind: KIND, t: '2026-12-20T10:00:00Z', type: 'note', verdict: 'info', subject: { cluster: 'c' } }), []);
});

test('add: refuses a bad record or a tampered bundle and writes nothing; --from merges with flags', () => {
  const d = path.join(tmp(), 'b');
  assert.throws(() => addRecord(d, { t: '2026-12-20T10:00:00Z', type: 'diag', verdict: 'pass', subject: { cluster: 'c' }, tool: { name: 'x' } }), /subject.node/);
  assert.equal(fs.existsSync(path.join(d, 'evidence.jsonl')), false);
  assert.throws(() => addRecord(d, { t: '2026-12-20T10:00:00Z', type: 'note', verdict: 'info', subject: { cluster: 'c' }, artifacts: [{ name: 'x.txt', sha256: 'a'.repeat(64), bytes: 1 }] }), /no raw\//);
  const t = copy();
  write(t, lines(t).map((l, i) => (i === 0 ? l.replace('"pass"', '"fail"') : l)));
  const before = fs.readFileSync(path.join(t, 'evidence.jsonl'), 'utf8');
  assert.throws(() => addRecord(t, { t: '2026-12-21T10:00:00Z', type: 'note', verdict: 'info', subject: { cluster: 'c' } }), /does not verify/);
  assert.equal(fs.readFileSync(path.join(t, 'evidence.jsonl'), 'utf8'), before);
  // a pipeline writes the record body; flags fill or override it
  const body = path.join(tmp(), 'rec.json');
  fs.writeFileSync(body, JSON.stringify({ type: 'storage', verdict: 'pass', subject: { cluster: 'c', node: 'n1' }, tool: { name: 'fio', version: '3.38' }, measurements: { readBw: { value: 12.5, unit: 'GB/s' } }, t: '2026-12-20T09:00:00Z' }));
  const r = run(['proof', 'add', d, '--from', body, '--measure', 'readIops=900000:IOPS', '--by', 'ci', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout).proof;
  assert.deepEqual([out.seq, out.record.tool.version, out.record.by, Object.keys(out.record.measurements).sort()], [1, '3.38', 'ci', ['readBw', 'readIops']]);
  assert.match(run(['proof', 'add', d, '--type', 'note', '--cluster', 'c', '--verdict', 'info', '--measure', 'x=fast']).stderr, /name=value:unit/);
  assert.match(run(['proof', 'add', d, '--type', 'note', '--cluster', 'c', '--verdict', 'info', '--raw', 'nope.txt']).stderr, /no such file/);
  assert.match(run(['proof', 'show', d]).stderr, /proof add DIR/);
});

test('CLI verify: text and --json, exit 1 on a problem; over MCP verify is run_command and add is not', () => {
  const ok = run(['proof', 'verify', GOLDEN, '--head', HEAD]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /burn-in\s+fail mi300x-01\/2\s+amd MI300X\s+rvs\s+gflops 81000 GFLOPS\s+\[rvs-gst.txt\]/);
  assert.match(ok.stdout, new RegExp(`^ok: 4 record\\(s\\), 4 node\\(s\\), 4 raw file\\(s\\), vendors amd, gaudi, nvidia; head ${HEAD}$`, 'm'));
  const d = copy(); write(d, lines(d).slice(0, 3));
  const cwd = tmp(), bad = run(['proof', 'verify', d, '--head', HEAD, '--json'], cwd);
  assert.equal(bad.status, 1);
  const j = JSON.parse(bad.stdout).proof;
  assert.deepEqual([j.ok, j.records, j.problems[0].code], [false, 3, 'head']);
  assert.deepEqual(fs.readdirSync(cwd), [], 'no store is created');
  assert.deepEqual(runArgv('fleetops proof verify', [GOLDEN]), ['fleetops', 'proof', 'verify', GOLDEN]);
  assert.throws(() => runArgv('fleetops proof add', [GOLDEN]), /not a command/);
});
