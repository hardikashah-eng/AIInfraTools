// TraceLens reports in the data layer: the fixtures are TraceLens-shaped reports written by pandas as TraceLens writes
// them (tests/fixtures/tracelens/make-fixtures.py): profile A as a CSV directory (--output_csvs_dir), profile B, the
// same job after an upgrade with GEMM kernels 30% slower, as an .xlsx workbook.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as TL from '../src/adapters/tracelens.mjs';
import { readXlsx, unzip } from '../src/xlsx.mjs';
import { kernelReport, compareProfiles, profiles } from '../src/kernels.mjs';
import { MemStore } from '../src/memstore.mjs';
import { validate } from '../src/schema.mjs';
import { openStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FX = path.join(here, 'fixtures', 'tracelens'), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const A = path.join(FX, 'llama-node1-before'), B = path.join(FX, 'llama-node2-after.xlsx');
const T = Date.parse('2026-12-08T18:00:00Z') / 1000, D = 86400;
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const near = (x, y, e = 1e-6) => assert.ok(Math.abs(x - y) < e, `${x} ≠ ${y}`);

function seed() {
  const s = new MemStore();
  s.append('kernel', TL.tracelens(TL.readReport(A), { profile: 'before', job: 'llama', node: 'node-1', gpu: 0, t: T - D }));
  s.append('kernel', TL.tracelens(TL.readReport(B), { profile: 'after', job: 'llama', node: 'node-2', gpu: 0, t: T }));
  const dev = (node, t, clockMHz, extra = {}) => ({ t, node, gpu: '0', vendor: 'amd', kind: 'gpu', sku: 'MI300X', clockMHz, tempC: 60, ...extra });
  s.append('device', [dev('node-1', T - D, 2100), dev('node-9', T - D, 2100), dev('node-2', T, 2100), dev('node-9', T, 2090), dev('node-8', T, 2110)]);
  s.append('inventory', [
    { t: T - 2 * D, node: 'node-1', devices: 8, versions: { rocm: '6.4.1', hipblaslt: '0.12' } },
    { t: T - 2 * D, node: 'node-2', devices: 8, versions: { rocm: '7.0.0', hipblaslt: '1.0' } },
  ]);
  s.append('change', [{ t: T - D / 2, kind: 'driver', target: 'node-2', summary: 'ROCm 7.0 rollout wave 1' }]);
  return s;
}

test('the report from a CSV directory and from an .xlsx workbook: every level, TraceLens column names, units in ms', () => {
  const a = TL.tracelens(TL.readReport(A), { profile: 'a', t: 1 }), b = TL.tracelens(TL.readReport(B), { profile: 'b', t: 1 });
  const levels = rs => rs.reduce((m, r) => ({ ...m, [r.level]: (m[r.level] || 0) + 1 }), {});
  assert.deepEqual(levels(a), { timeline: 8, category: 3, op: 3, kernel: 2, roofline: 3, collective: 1 });
  assert.deepEqual(levels(b), levels(a), 'the workbook reads the same as the CSVs');
  const g = a.find(r => r.level === 'roofline' && r.args === 'M=8192 N=28672 K=8192');
  assert.deepEqual(g, { t: 1, profile: 'a', source: 'tracelens', level: 'roofline', sheet: 'GEMM', name: 'aten::mm', args: 'M=8192 N=28672 K=8192', spec: 'matrix_bf16', timeMs: 31.5, tflops: 520, tbps: 0.9, rooflinePct: 40, flopsPerByte: 5461.3 });
  const k = b.find(r => r.level === 'kernel' && r.category === 'GEMM');
  assert.deepEqual([k.name, k.op, k.count, k.timeMs], ['Cijk_Alik_Bljk_BBS_BH_MT256x256x64', 'aten::mm', 960, 58.5]);
  const c = a.find(r => r.level === 'collective');
  assert.deepEqual([c.name, c.groupSize, c.msgMB, c.count, c.timeMs, c.rank], ['allreduce', 8, 128, 40, 18, 0]);
  assert.equal(a.find(r => r.name === 'total_time').timeMs, 82);
  assert.equal(b.find(r => r.level === 'roofline' && r.sheet === 'SDPA_fwd').args, '((8, 64, 4096, 128), (8, 8, 4096, 128))');
  for (const r of [...a, ...b]) assert.deepEqual(validate('kernel', r), []);
  assert.match(validate('kernel', { t: 1, profile: 'p', level: 'warp', name: 'x' })[0], /level "warp" is not one of/);
  assert.throws(() => TL.tracelens({}, {}), /needs a profile/);
  assert.equal(TL.tracelens(TL.readReport(A), { profile: 'a', top: 1 }).filter(r => r.level === 'op').length, 1);
});

test('xlsx reader: shared and inline strings, numbers, booleans, gaps; a file that is not a zip fails clearly', () => {
  const wb = readXlsx(fs.readFileSync(B));
  assert.deepEqual(Object.keys(wb), ['gpu_timeline', 'ops_summary_by_category', 'ops_summary', 'kernel_summary', 'GEMM', 'SDPA_fwd', 'coll_analysis']);
  assert.equal(wb.coll_analysis[0]['In split size'], null, 'an empty cell is null');
  assert.ok(unzip(fs.readFileSync(B)).has('xl/workbook.xml'));
  assert.throws(() => readXlsx(Buffer.from('not a zip at all, just text padding the buffer past twenty-two bytes')), /not a zip archive/);
  assert.deepEqual(TL.csvRows('a,b\n"x, y","say ""hi"""\r\n\n'), [{ a: 'x, y', b: 'say "hi"' }]);
});

test('one profile: the GEMM furthest below roofline is the largest finding; healthy clocks add no hardware finding', () => {
  const r = kernelReport(seed(), 'before');
  assert.equal(r.total, 82);
  assert.deepEqual(r.context.nodes, ['node-1']);
  assert.equal(r.context.clockMHz, 2100);
  assert.equal(r.context.fleetClockMHz, 2100);
  assert.deepEqual(r.findings.map(f => f.kind), ['kernel', 'kernel', 'kernel'], 'two GEMM shapes and attention, each over 3% recoverable');
  assert.match(r.findings[2].what, /^SDPA_fwd/);
  near(r.findings[0].ms, 31.5 * 0.6);
  assert.match(r.findings[0].what, /GEMM M=8192 N=28672 K=8192 \(aten::mm\) runs at 40% of roofline over 31\.5 ms, 38% of the profile/);
  assert.equal(r.categories[0].name, 'GEMM');
});

test('one profile on a slow, throttled GPU: the hardware finding says the kernels are fine and the node is not', () => {
  const s = seed();
  s.append('kernel', TL.tracelens(TL.readReport(A), { profile: 'on-node-3', job: 'llama', node: 'node-3', gpu: 0, t: T }));
  s.append('device', [{ t: T, node: 'node-3', gpu: '0', sku: 'MI300X', clockMHz: 1500, tempC: 96, throttle: true }]);
  s.append('log', [{ t: T - 600, node: 'node-3', code: 'amdgpu_ras_ue', class: 'ecc', severity: 'hard', source: 'kernel' }]);
  const r = kernelReport(s, 'on-node-3');
  const hw = r.findings.filter(f => f.kind === 'hardware');
  assert.match(hw[0].what, /its GPUs ran at 1500 MHz against 2100 MHz on other MI300X GPUs, throttled, up to 96 °C/);
  assert.match(hw[0].do, /the kernels are fine; node-3 is slow/);
  assert.match(hw[1].what, /fault evidence on node-3: amdgpu_ras_ue/);
  assert.throws(() => kernelReport(s, 'nope'), /no kernel records for profile "nope"/);
});

test('two profiles: GEMM alone 30% slower is a kernel regression, named with the version changes between them', () => {
  const r = compareProfiles(seed(), 'before', 'after');
  near(r.totalDelta, 14.3, 1e-9);
  assert.equal(r.categories[0].name, 'GEMM');
  near(r.categories[0].ratio, 1.3);
  assert.deepEqual(r.causes.map(c => c.kind), ['kernel']);
  assert.match(r.causes[0].what, /GEMM kernels 30% slower \(45\.0 → 58\.5 ms\) while the rest held/);
  assert.match(r.causes[0].do, /hipblaslt 0\.12 → 1\.0; rocm 6\.4\.1 → 7\.0\.0; driver node-2: ROCm 7\.0 rollout wave 1/);
});

test('two profiles: every kernel 20% slower with the clock 20% lower is the GPU; exposed communication and idle growth are named', () => {
  const s = seed(), scale = (f, extra = {}) => TL.tracelens(TL.readReport(A), { profile: 'x', t: T }).map(r => ({ ...r, profile: 'slow', node: 'node-3', ...(Number.isFinite(r.timeMs) && (r.level === 'category' || r.name === 'computation_time') ? { timeMs: r.timeMs * f } : {}), ...(extra[r.name] != null && r.level === 'timeline' ? { timeMs: extra[r.name] } : {}) }));
  s.append('kernel', scale(1.2, { total_time: 82 * 1.2 }));
  s.append('device', [{ t: T, node: 'node-3', gpu: '0', sku: 'MI300X', clockMHz: 1750 }]);
  const r = compareProfiles(s, 'before', 'slow');
  assert.deepEqual(r.causes.map(c => c.kind), ['hardware']);
  assert.match(r.causes[0].what, /every kind of kernel is 20% slower, as the GPU clock is \(2100 → 1750 MHz\)/);
  const s2 = seed();
  s2.append('kernel', scale(1.0, { exposed_comm_time: 16, idle_time: 12, total_time: 100 }).map(r => ({ ...r, profile: 'netslow' })));
  const r2 = compareProfiles(s2, 'before', 'netslow');
  assert.deepEqual(r2.causes.map(c => [c.kind, c.ms]), [['communication', 10], ['host', 8]]);
});

test('CLI: import a CSV directory and a workbook, list profiles, report one and compare two', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fo-tl-')), 's');
  let im = run(['data', 'import', 'tracelens', A, '--store', dir, '--job', 'llama', '--node', 'node-1', '--gpu', '0', '--profile', 'before', '--t', '2026-12-07T18:00:00Z']);
  assert.equal(im.status, 0, im.stderr);
  im = run(['data', 'import', 'tracelens', B, '--store', dir, '--job', 'llama', '--node', 'node-2', '--gpu', '0', '--t', '2026-12-08T18:00:00Z', '--json']);
  assert.equal(JSON.parse(im.stdout).imported.kernel.written, 20);
  assert.deepEqual(profiles(await openStore(dir)).map(p => p.profile), ['before', 'llama-node2-after']);
  assert.match(run(['kernels', '--store', dir]).stdout, /before +2026-12-07T18:00:00Z {2}llama {2}node-1\/0/);
  const one = run(['kernels', 'before', '--store', dir]);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /compute 88%, exposed communication 7%, exposed memcpy 0%, idle 5%/);
  assert.match(one.stdout, /KERNEL {8}GEMM M=8192 N=28672 K=8192/);
  const cmp = run(['kernels', 'before', '--vs', 'llama-node2-after', '--store', dir]);
  assert.equal(cmp.status, 0, cmp.stderr);
  assert.match(cmp.stdout, /GEMM +45\.0 ms → +58\.5 ms {2}×1\.30/);
  assert.match(cmp.stdout, /KERNEL {8}13\.5 ms {2}GEMM kernels 30% slower/);
  assert.match(run(['kernels', '--store', path.join(path.dirname(dir), 'empty')]).stdout, /no profiles in the store/);
});
