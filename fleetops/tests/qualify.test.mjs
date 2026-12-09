// GPU performance qualification: a fleet of H100 nodes measured with tools/gpu-qualify.py. gpu-4's GPU 5 has degraded
// HBM, every GPU of gpu-5 sits on a PCIe link trained narrow, gpu-3's GPU 2 lost GEMM speed since its last run while
// still near its peers, gpu-2 has only 6 of 8 GPUs measured, gpu-7's GPU 0 could not run the work, and one MI300X
// node has no peers. All of them would pass a diagnostic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { qualify, perfCheck } from '../src/qualify.mjs';
import { evaluate } from '../src/admission.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs'), PY = path.join(here, '..', 'tools', 'gpu-qualify.py');
const T = Date.parse('2026-12-08T18:00:00Z') / 1000, D = 86400, H100 = 'NVIDIA H100 80GB HBM3';
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const perf = (node, gpu, o = {}, t = T - 3600) => ({ t, node, gpu: String(gpu), check: 'gpu-perf', sku: H100, gemmTflops: 700 + (gpu % 3), hbmGBps: 2900 + 5 * gpu, h2dGBps: 52, d2hGBps: 50, ok: true, ...o });

function fleet() {
  const recs = [];
  for (const n of [1, 2, 3, 4, 5, 7]) for (let g = 0; g < 8; g++) {
    if (n === 2 && g >= 6) continue;
    const o = n === 4 && g === 5 ? { hbmGBps: 2100 } : n === 5 ? { h2dGBps: 26, d2hGBps: 25 } : n === 3 && g === 2 ? { gemmTflops: 650 } : n === 7 && g === 0 ? { ok: false, detail: 'RuntimeError: CUDA error: an illegal memory access', gemmTflops: undefined } : {};
    recs.push(perf(`gpu-${n}`, g, o));
  }
  recs.push(perf('gpu-3', 2, { gemmTflops: 760 }, T - 20 * D), perf('gpu-1', 0, { gemmTflops: 690 }, T - 20 * D));
  recs.push(...Array.from({ length: 8 }, (_, g) => ({ t: T - 3600, node: 'mi-1', gpu: String(g), check: 'gpu-perf', sku: 'AMD Instinct MI300X', gemmTflops: 650, hbmGBps: 4100, h2dGBps: 55, d2hGBps: 54 })));
  recs.push(perf('gpu-old', 0, {}, T - 60 * D));
  return recs;
}
function seed() {
  const s = new MemStore();
  s.append('inventory', [...[1, 2, 3, 4, 5, 7].map(n => ({ t: T - 30 * D, node: `gpu-${n}`, sku: H100, devices: 8 })), { t: T - 30 * D, node: 'mi-1', sku: 'AMD Instinct MI300X', devices: 8 }]);
  s.append('check', fleet());
  return s;
}

test('each GPU against the same SKU elsewhere and its own last run: slow, regressed, failed, missing and pass', () => {
  const r = qualify(seed(), { now: T });
  assert.deepEqual(r.nodes.map(n => [n.node, n.status, n.bad]), [
    ['gpu-1', 'pass', []], ['gpu-2', 'missing', []], ['gpu-3', 'fail', ['2']], ['gpu-4', 'fail', ['5']], ['gpu-5', 'fail', ['0', '1', '2', '3', '4', '5', '6', '7']], ['gpu-7', 'fail', ['0']], ['mi-1', 'missing', []],
  ], 'a result older than the window (gpu-old) is ignored');
  const g = (node, gpu) => r.gpus.find(x => x.node === node && x.gpu === gpu);
  const hbm = g('gpu-4', '5');
  assert.equal(hbm.status, 'slow');
  assert.equal(hbm.findings[0].metric, 'hbmGBps');
  assert.ok(hbm.findings[0].z < -10, 'far outside the peers');
  assert.match(hbm.findings[0].what, /^HBM 2100 GB\/s, 72% of 29\d\d GB\/s \(median of \d+ NVIDIA H100 80GB HBM3 GPU\(s\) on other nodes; z -\d+/);
  assert.deepEqual(g('gpu-5', '3').findings.map(f => f.metric), ['h2dGBps', 'd2hGBps'], 'a whole node on a narrow PCIe link is caught against the other nodes');
  const reg = g('gpu-3', '2');
  assert.equal(reg.status, 'regressed');
  assert.match(reg.findings[0].what, /GEMM 650 TFLOPS, down from 760 TFLOPS at its previous qualification/);
  assert.equal(g('gpu-1', '0').status, 'pass', '690 → 700 is no regression');
  assert.equal(g('gpu-1', '0').prevT, T - 20 * D);
  assert.equal(g('gpu-7', '0').status, 'failed');
  assert.match(g('gpu-7', '0').findings[0], /illegal memory access/);
  assert.match(g('mi-1', '0').missing[0], /GEMM: nothing to compare with \(fewer than 3 peers, no perfRef\.AMD Instinct MI300X\)/);
  const withRef = qualify(seed(), { now: T, policy: { perfRef: { 'AMD Instinct MI300X': { gemmTflops: 660, hbmGBps: 4200, h2dGBps: 55, d2hGBps: 55 } } } });
  assert.equal(withRef.nodes.find(n => n.node === 'mi-1').status, 'pass', 'the policy reference stands in for peers');
  assert.equal(qualify(seed(), { now: T, policy: { perfFrac: 0.7 } }).nodes.find(n => n.node === 'gpu-4').status, 'pass', 'policy perfFrac applies');
  assert.deepEqual(qualify(new MemStore(), { now: T }), { at: T, nodes: [], gpus: [] });
});

test('the admission check: reported always, gating only when the policy requires gpu-perf', () => {
  const s = seed();
  assert.deepEqual(perfCheck(s, 'gpu-1', { now: T }).status, 'pass');
  assert.match(perfCheck(s, 'gpu-1', { now: T }).evidence, /8 GPU\(s\) within 90% of their peers: GEMM 70\d TFLOPS, HBM 29\d\d GB\/s, host→device 52\.0 GB\/s, device→host 50\.0 GB\/s/);
  assert.match(perfCheck(s, 'gpu-4', { now: T }).evidence, /GPU 5: HBM 2100 GB\/s, 72%/);
  assert.deepEqual([perfCheck(s, 'gpu-2', { now: T }).status, perfCheck(s, 'gpu-2', { now: T }).evidence], ['missing', '6 of 8 GPUs measured']);
  assert.match(perfCheck(s, 'mi-1', { now: T }).fix, /perfRef/);
  assert.match(perfCheck(s, 'nowhere', { now: T }).fix, /tools\/gpu-qualify\.py/);
  const base = evaluate(s, 'gpu-4', { now: T });
  assert.equal(base.checks.find(c => c.name === 'gpu-perf').status, 'fail');
  assert.ok(!base.failed.includes('gpu-perf'), 'not required by default: existing gates are unchanged');
  const gated = evaluate(s, 'gpu-4', { now: T, policy: { require: ['gpu-perf'] } });
  assert.deepEqual([gated.verdict, gated.failed], ['reject', ['gpu-perf']]);
  assert.equal(evaluate(s, 'gpu-1', { now: T, policy: { require: ['gpu-perf'] } }).verdict, 'admit');
  assert.equal(evaluate(s, 'gpu-4', { now: T, policy: { require: ['gpu-perf'], qualify: { perfFrac: 0.7 } } }).verdict, 'admit', 'policy.qualify tunes the check');
});

test('CLI: import the script\'s output as admission records, then qualify the fleet, one node, or the failing ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-q-')), store = path.join(dir, 's'), f = path.join(dir, 'perf.jsonl');
  fs.writeFileSync(f, fleet().map(r => JSON.stringify({ record: 'check', ...r })).join('\n') + '\n');
  assert.equal(run(['data', 'import', 'admission', f, '--store', store]).status, 0);
  const all = run(['qualify', '--store', store, '--at', '2026-12-08T18:00:00Z']);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /GPU qualification at 2026-12-08T18:00:00Z: 7 node\(s\): 2 pass, 4 fail, 1 missing/, 'without inventory, gpu-2\'s two unmeasured GPUs are not known');
  assert.match(all.stdout, /FAIL {5}gpu-4 {2}NVIDIA H100 80GB HBM3 {2}8 GPU\(s\)/);
  assert.match(all.stdout, /GPU 5 SLOW {6}HBM 2100 GB\/s/);
  assert.match(all.stdout, /GPU 2 REGRESSED GEMM 650 TFLOPS/);
  assert.match(all.stdout, /GPU 0 FAILED {4}the qualification did not run/);
  assert.match(all.stdout, /keep the node out/);
  const one = run(['qualify', 'gpu-5', '--store', store, '--at', '2026-12-08T18:00:00Z', '--json']);
  assert.deepEqual(JSON.parse(one.stdout).qualify.nodes.map(n => n.node), ['gpu-5']);
  const failing = JSON.parse(run(['qualify', '--failing', '--store', store, '--at', '2026-12-08T18:00:00Z', '--json']).stdout).qualify.nodes;
  assert.deepEqual(failing.map(n => n.node), ['gpu-3', 'gpu-4', 'gpu-5', 'gpu-7', 'mi-1']);
  const pol = path.join(dir, 'p.json'); fs.writeFileSync(pol, JSON.stringify({ qualify: { perfFrac: 0.5, regressFrac: 0.5 } }));
  assert.match(run(['qualify', '--store', store, '--at', '2026-12-08T18:00:00Z', '--policy', pol]).stdout, /5 pass, 1 fail, 1 missing/);
  assert.match(run(['qualify', '--store', path.join(dir, 'empty')]).stdout, /no GPU performance results/);
  assert.notEqual(run(['qualify', 'nope', '--store', store, '--at', '2026-12-08T18:00:00Z']).status, 0);
});

test('gpu-qualify.py: compiles, and its arithmetic and output with a stand-in for torch', () => {
  const py = spawnSync('python3', ['-c', 'import sys; print(sys.version_info[0])']);
  if (py.error) return; // no python here
  assert.equal(spawnSync('python3', ['-m', 'py_compile', PY]).status, 0);
  fs.rmSync(path.join(here, '..', 'tools', '__pycache__'), { recursive: true, force: true });
  // a stand-in exposing the few torch calls the script makes; each timed op "takes" a fixed time
  const fake = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('q', sys.argv[1]); q = importlib.util.module_from_spec(spec); spec.loader.exec_module(q)
class T:
    def __matmul__(self, o): return self
    def copy_(self, *a, **k): return self
    def pin_memory(self): return self
class E:
    def __init__(self, **k): pass
    def record(self): pass
    def synchronize(self): pass
    def elapsed_time(self, other): return 2.0
class Cuda:
    Event = E
    def is_available(self): return True
    def device_count(self): return 2
    def get_device_name(self, i): return 'Fake GPU'
    def set_device(self, d): pass
    def synchronize(self, d=None): pass
    def empty_cache(self): pass
class Torch:
    bfloat16 = 'bf16'; float32 = 'fp32'; cuda = Cuda()
    def device(self, *a): return a
    def randn(self, *a, **k): return T()
    def empty(self, *a, **k): return T()
q.main(['--node', 'n1', '--size', '1024', '--hbm-gb', '1', '--pcie-gb', '0.5', '--iters', '3', '--warmup', '1'], torch=Torch())
print(q.tflops(1024, 0), q.gbps(1, 0))
`;
  const out = spawnSync('python3', ['-c', fake, PY], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trim().split('\n'), recs = lines.slice(0, 2).map(l => JSON.parse(l));
  assert.deepEqual(recs.map(r => [r.record, r.node, r.gpu, r.check, r.sku, r.ok]), [['check', 'n1', '0', 'gpu-perf', 'Fake GPU', true], ['check', 'n1', '1', 'gpu-perf', 'Fake GPU', true]]);
  // 2 ms per op: 2·1024³ FLOP → 1.1 TFLOPS; HBM read+write of 1 GB → 1000 GB/s; 0.5 GB over PCIe → 250 GB/s
  assert.deepEqual([recs[0].gemmTflops, recs[0].hbmGBps, recs[0].h2dGBps, recs[0].d2hGBps], [1.1, 1000, 250, 250]);
  assert.equal(lines[2], 'None None', 'a zero time gives no number rather than infinity');
  const text = fs.readFileSync(PY, 'utf8');
  assert.match(text, /"check": "gpu-perf"/);
});
